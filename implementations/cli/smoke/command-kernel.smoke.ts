/**
 * Broker-free smoke for the command kernel: parseCommandArgs semantics —
 * strict flags, shorts, positional gating, rawArgs passthrough — plus commandUsage
 * generation and the dispatcher's flag-name completion. Run: pnpm smoke:cli-kernel
 */
import "@cotal-ai/smoke-kit";
import "./update-isolation.js";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { once } from "node:events";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { commandUsage, findCommand, globalConfigDir, parseCommandArgs, registry, type Command } from "@cotal-ai/core";
import type { InstalledExtension } from "@cotal-ai/workspace";
import "../src/index.js"; // self-register the CLI commands (for the completion check)
import { complete } from "../src/commands/completion.js";
import { scaffoldCheckCommand } from "../src/commands/endpoint-authoring.js";
import { displayCmd } from "../src/lib/self-exec.js";
import { EXT_UPDATE_PARENT_ENV, ext } from "../src/commands/ext.js";
import { heldUpdateClosureNonce, hostPackageDir, isCommandFailure, MeshTargetError, seededCommandsMismatch, telemetrySettingsPath, writeUpdateRecovery, readUpdateRecovery, clearUpdateRecovery, markInitialActivation } from "@cotal-ai/workspace";
import { executeUpdate, recoverInterruptedUpdate, updateFlags, installedUpdatePrefix, parseNpmVersion, printLegacyReport, reportRunningManagers, update, validateUpdateArguments, verifyCurrentExtension, verifyGlobalEntry, type UpdateRuntime } from "../src/commands/update.js";
import { runNpmAsync } from "../src/commands/update-process.js";
import { supervisorMayServe } from "../src/lib/manager-proc.js";
import { claimExtensionMutation, claimExtensionUpdatePass } from "../src/lib/ext-mutation.js";
import { compareSemver } from "../src/seed/reconcile.js";

// The probe children strip COTAL_* from their environment; this opt-out survives that filter.
process.env.DO_NOT_TRACK = "1";

const noop = async (): Promise<void> => {};

// Explicit empty values refuse before selection, account reads, connector seeding or network access.
// The same isolated CLI also exercises offline simulation refusals.
{
  const root = mkdtempSync(join(tmpdir(), "cotal-empty-args-"));
  const config = join(root, "config");
  const home = join(root, "cotal");
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))),
    HOME: join(root, "home"), COTAL_HOME: home, XDG_CONFIG_HOME: config,
    COTAL_NO_UPDATE_CHECK: "1", COTAL_TELEMETRY: "off", NO_COLOR: "1",
    COTAL_FEEDBACK_URL: "https://127.0.0.1:1",
  };
  const run = (words: string[], extraEnv?: NodeJS.ProcessEnv) => spawnSync(process.execPath, [join(import.meta.dirname, "../../../bin/dist/cotal.js"), ...words], {
    cwd: root, env: { ...env, ...extraEnv }, encoding: "utf8", timeout: 30_000,
  });
  try {
    const cases: string[][] = [];
    for (const value of ["", "   "]) {
      cases.push(
        ["use", value], ["space", "show", value], ["space", "forget", value],
        ["spawn", value, "--dry-run"], ["persona", "create", "reviewer", "--file", value],
        ["persona", "create", "reviewer", "--from", value, "--subscribe", ""],
        ["history", "general", "--from", value], ["history", "general", "--grep", value],
        ["models", "--harness", value], ["models", "-H", value], ["sync", "--idp", value],
      );
    }
    for (const url of ["not-a-url", "http://example.test/auth", "https://user:secret@example.test/auth", "https://example.test/auth?q=1", "https://example.test/auth#part"])
      cases.push(["sync", "--idp", url]);
    for (const words of cases) {
      for (const output of ["--json", "--plain", undefined]) {
        const result = run([...words, ...(output ? [output] : [])]);
        const label = JSON.stringify([...words, output]);
        assert.equal(result.error, undefined, label);
        assert.equal(result.status, 1, `${label}: ${result.stdout}${result.stderr}`);
        if (output === "--json") {
          assert.equal(JSON.parse(result.stdout).error.code, "USAGE_INVALID", label);
          assert.equal(result.stderr, "", label);
        } else {
          if (output === "--plain") assert.match(result.stderr, /USAGE_INVALID/, label);
          assert.match(result.stderr, /Usage|Next/, label);
        }
        assert.ok(!existsSync(join(config, "cotal", "extensions")), "invalid input never seeds connectors");
        assert.ok(!existsSync(join(home, "current-mesh")), "invalid input never selects a space");
      }
    }
    const missingSpace = /^--space needs a value$/;
    const blankSpace = /^--space\/-s is empty; name one space$/;
    const repeatedSpace = /^Option '-s, --space' cannot be repeated$/;
    function checkStreamRefusal(words: string[], stream: string, target: object, message: RegExp, remedy?: string, extraEnv?: NodeJS.ProcessEnv): void {
      const result = run(words, extraEnv);
      const label = JSON.stringify(words);
      assert.equal(result.status, 1, `${label}: ${result.stdout}${result.stderr}`);
      assert.equal(result.stderr, "", label);
      const records = result.stdout.trimEnd().split("\n").map((line) => JSON.parse(line));
      assert.deepEqual(records.map(({ schemaVersion, stream, type, target }) => [schemaVersion, stream, type, target]),
        [[1, stream, "error", target], [1, stream, "end", target]], label);
      assert.equal(records[0].data.code, "USAGE_INVALID", label);
      assert.match(records[0].data.message, message, label);
      if (remedy !== undefined) assert.equal(records[0].data.remedy, remedy, label);
      assert.equal(records[1].data.reason, "setup-failed", label);
    }
    const invalidTelemetry = { DO_NOT_TRACK: undefined, COTAL_TELEMETRY: "invalid-fixture-level" };
    for (const [stream, words, target] of [
      ["watch", ["watch", "--space", "chosen", "-j"], { requestedSpace: "chosen" }],
      ["watch", ["watch", "-j", "--space"], { requestedSpace: null }],
      ["history", ["history", "#review", "--follow", "-j"], { space: null, channel: "review", dms: false }],
      ["membership", ["channel", "members", "#review", "--follow", "-j"], { space: null, channel: "review" }],
    ] as const) checkStreamRefusal([...words], stream, target, /^COTAL_TELEMETRY must be/, undefined, invalidTelemetry);
    for (const [flags, requestedSpace, message, remedy] of [
      [["--view", "bad", "--json"], null, /^watch --view takes feed/],
      [["--space", "watch-test", "--view", "bad", "--json"], "watch-test", /^watch --view takes feed/],
      [["-j", "--space"], null, missingSpace, "write --space <s>"],
      [["--space", "--json"], null, missingSpace, "write --space <s>"],
      [["-j", "--space", "--space", "other"], null, missingSpace, "write --space <s>"],
      [["-js", "--space=other"], null, missingSpace, "write --space <s>"],
      [["-j", "--space", "first", "--space"], null, missingSpace, "write --space <s>"],
      [["-j", "--space", "watch-test", "--view"], "watch-test", /^--view needs a value$/, "write --view <view>"],
      [["-js"], null, missingSpace, "write --space <s>"],
      [["--json", "--space="], null, blankSpace],
      [["--json", "-s", "  "], null, blankSpace],
      [["-j", "--space=", "-sarchive"], null, repeatedSpace],
      [["-j", "--space=first", "-sarchive"], "archive", repeatedSpace],
    ] as const) {
      checkStreamRefusal(["watch", ...flags], "watch", { requestedSpace }, message, remedy);
    }
    for (const [stream, words, target] of [
      ["history", ["history", "#review"], { space: null, channel: "review", dms: false }],
      ["membership", ["channel", "members", "#review"], { space: null, channel: "review" }],
    ] as const) {
      checkStreamRefusal([...words, "-j", "--follow", "--space"], stream, target, missingSpace, "write --space <s>");
      checkStreamRefusal([...words, "-j", "--follow", "--space", "--space", "other"], stream, target, missingSpace, "write --space <s>");
      checkStreamRefusal([...words, "-j", "--follow", "--space=  "], stream, target, blankSpace);
    }
    checkStreamRefusal(["history", "--follow", "--dms", "--space", "\u00a0\t", "-sarchive", "-j"],
      "history", { space: null, channel: null, dms: true }, repeatedSpace);
    checkStreamRefusal(["channel", "members", "#review", "--follow", "-s", "\u00a0\t", "--space=archive", "-j"],
      "membership", { space: null, channel: "review" }, repeatedSpace);

    const upHelp = run(["up", "--help"]);
    assert.equal(upHelp.status, 0, upHelp.stderr);
    const upText = upHelp.stdout.replace(/\s+/g, " ");
    assert.match(upText, /\[--foreground \| \[-d\|--detach\] \[-j\|--json\|--plain\]\]/);
    assert.equal((upText.match(/without --foreground/g) ?? []).length, 2);
    const prepared = run(["space", "create", "sample"], { COTAL_SKIP_CONNECTOR_SEED: "1" });
    assert.equal(prepared.status, 0, prepared.stdout + prepared.stderr);
    const foreground = ["up", "--foreground", "--open", "--no-manager", "--server", "nats://127.0.0.1:37026"];
    const jsonForeground = run([...foreground, "--json"]);
    assert.equal(jsonForeground.status, 1, jsonForeground.stdout + jsonForeground.stderr);
    assert.equal(jsonForeground.stderr, "");
    const error = JSON.parse(jsonForeground.stdout).error;
    assert.equal(error.code, "USAGE_INVALID");
    assert.match(error.remedy, /omit --json .* or omit --foreground/);
    const plainForeground = run([...foreground, "--plain"]);
    assert.equal(plainForeground.status, 1, plainForeground.stdout + plainForeground.stderr);
    assert.match(`${plainForeground.stdout}\n${plainForeground.stderr}`.replace(/\s+/g, " "), /omit --plain .* or omit --foreground/);

    const feedbackHelp = run(["feedback", "--help"]);
    assert.equal(feedbackHelp.status, 0, feedbackHelp.stderr);
    const feedbackUsage = feedbackHelp.stdout.split("Usage\n")[1]?.split("\n\n")[0] ?? "";
    assert.match(feedbackUsage, /--key-file\s+<private-file>/);
    assert.doesNotMatch(feedbackHelp.stdout, /--key(?!-file)\b/);
    const legacyKey = run(["feedback", "Example report", "--key", "private-placeholder", "--json"]);
    assert.equal(legacyKey.status, 1, legacyKey.stderr);
    assert.equal(legacyKey.stderr, "");
    const keyError = JSON.parse(legacyKey.stdout).error;
    assert.equal(keyError.code, "USAGE_INVALID");
    assert.match(keyError.message, /no request was made/);
    assert.doesNotMatch(legacyKey.stdout, /private-placeholder/);

    const sync = run(["sync", "--json"]);
    assert.equal(sync.status, 0, sync.stdout + sync.stderr);
    assert.deepEqual(JSON.parse(sync.stdout).result.accounts, []);
    assert.ok(!existsSync(join(config, "cotal", "extensions")), "catalog refresh never seeds connectors");
    for (const url of ["https://example.test/auth", "http://127.0.0.1:1234/auth", "http://[::1]:1234/auth"])
      assert.doesNotThrow(() => findCommand(registry.all<Command>("command"), "sync")!.validate!({ values: { idp: url }, positionals: [], raw: [] }));

    for (const verb of ["answer", "amend"]) {
      const invalid = run(["run", verb, "auditrun", "paused", "--local", "--server", "nats://127.0.0.1:1", "--value", "true", "--by", "  ", "--json"],
        { COTAL_SKIP_CONNECTOR_SEED: "1" });
      assert.equal(invalid.status, 1, invalid.stdout + invalid.stderr);
      assert.equal(invalid.stderr, "");
      const report = JSON.parse(invalid.stdout);
      assert.equal(report.outcome, "refused");
      assert.equal(report.target, null);
      assert.equal(report.error.code, "USAGE_INVALID");
      assert.match(report.error.message, /requires --by <who>/);
      assert.equal(report.error.remedy, "add --by <who> to name the local answerer");
    }

    writeFileSync(join(root, "workflow.cotal.js"), 'const ok = await checkpoint("approve-plan", "Approve the plan?");\nlog(ok.status);\n');
    for (const words of [["start", "workflow.cotal.js"], ["resume", "run_sample"]]) {
      for (const timeout of ["9007199254740992ms", "9007199254740991s"]) {
        const invalid = run(["run", ...words, "--timeout", timeout, "--json"]);
        assert.equal(invalid.status, 1, invalid.stdout + invalid.stderr);
        assert.equal(invalid.stderr, "");
        const report = JSON.parse(invalid.stdout);
        assert.equal(report.outcome, "refused");
        assert.equal(report.error.code, "USAGE_INVALID");
        assert.match(report.error.message, /--timeout .* is out of range/);
        assert.ok(report.error.message.includes(timeout));
      }
    }
    if (process.platform !== "win32") {
      const retryEnv = { ...env, PATH: join(root, "empty-path"), COTAL_SKIP_CONNECTOR_SEED: "1" };
      const handler = "simulation results.json";
      writeFileSync(join(root, handler), "{}");
      const first = run(["run", "simulate", "workflow.cotal.js", "--handler", handler, "--json"], retryEnv);
      assert.equal(first.status, 5);
      const failure = JSON.parse(first.stdout).error;
      assert.equal(failure.cause.code, "L6001");
      const retry = /rerun with `([^`]+)`/.exec(failure.remedy)?.[1];
      assert.ok(retry, "missing simulation retry");
      writeFileSync(join(root, handler), '{"checkpoints":{"approve-plan":{"status":"resolved","value":true}}}');
      const copied = spawnSync("/bin/sh", ["-c", retry], { cwd: root, env: retryEnv, encoding: "utf8", timeout: 30_000 });
      assert.equal(copied.status, 0, copied.stderr);
      const receipt = JSON.parse(copied.stdout);
      assert.equal(receipt.target.file, "workflow.cotal.js");
      assert.equal(receipt.result.outcome, "completed");
    }
    writeFileSync(join(root, "bad-results.json"), '{"checkpoints":{"approve-plan":{"status":"done"}}}');
    const refused = run(["r", "simulate", "./workflow.cotal.js", "--handler", "./bad-results.json"]);
    assert.equal(refused.status, 1, refused.stdout + refused.stderr);
    const [diagnostic, next] = refused.stderr.split(/\r?\nNext\s*\r?\n/);
    assert.match(diagnostic ?? "", /invalid scripted checkpoint 'approve-plan' in \.\/bad-results\.json: status must be "resolved" or "expired"/);
    assert.match(diagnostic ?? "", /SCHEMA_INVALID/);
    assert.match(next?.replace(/\s+/g, " ") ?? "", /set checkpoints\.approve-plan\.status in \.\/bad-results\.json to "resolved" or "expired", then rerun the simulation/);

    writeFileSync(join(root, "warning-fail.js"), 'if (false) {\n  await fanOut(["x", "y"], (x) => sleep("1s", { name: "nap" }), { name: "fo" });\n}\nthrow "boom";\n');
    writeFileSync(join(root, "results.json"), "{}\n");
    const failed = run(["run", "simulate", "warning-fail.js", "--handler", "results.json", "--json"]);
    assert.equal(failed.status, 5, failed.stdout + failed.stderr);
    assert.equal(failed.stderr, "");
    const failedReceipt = JSON.parse(failed.stdout);
    assert.equal(failedReceipt.outcome, "failed");
    assert.equal(failedReceipt.error.code, "OPERATION_FAILED");
    assert.deepEqual(failedReceipt.warnings.map(({ code }: { code: string }) => code), ["L3021"]);

    writeFileSync(join(root, "bad-clock.json"), '{"clock":{"checkpoints":"1s"}}');
    const badScript = ["run", "simulate", "warning-fail.js", "--handler", "bad-clock.json"];
    const scriptJson = run([...badScript, "--json"]);
    assert.equal(scriptJson.status, 1, scriptJson.stdout + scriptJson.stderr);
    assert.equal(scriptJson.stderr, "");
    const scriptReceipt = JSON.parse(scriptJson.stdout);
    assert.equal(scriptReceipt.outcome, "refused");
    assert.equal(scriptReceipt.error.code, "SCHEMA_INVALID");
    assert.equal(scriptReceipt.target.file, "bad-clock.json");
    assert.match(scriptReceipt.error.remedy, /use clock\.checkpoint in bad-clock\.json/);
    assert.deepEqual(scriptReceipt.warnings.map(({ code }: { code: string }) => code), ["L3021"]);
    const scriptPlain = run([...badScript, "--plain"]);
    assert.equal(scriptPlain.status, 1, scriptPlain.stdout + scriptPlain.stderr);
    assert.equal(scriptPlain.stdout, "");
    assert.match(scriptPlain.stderr.replace(/\s+/g, " "), /L3021 .*Fix: Pass a key function.*unknown clock field 'checkpoints'.*use clock\.checkpoint in bad-clock\.json/);

    for (const [field, delay] of [["checkpoint", "soon"], ["turn", 100], ["ask", null], ["wait", "9007199254740992ms"]] as const) {
      writeFileSync(join(root, "bad-clock.json"), JSON.stringify({ checkpoints: { "approve-plan": { status: "resolved" } }, clock: { [field]: delay } }));
      const invalid = run(["run", "simulate", "workflow.cotal.js", "--handler", "bad-clock.json", "--json"]);
      assert.equal(invalid.status, 1, invalid.stdout + invalid.stderr);
      const report = JSON.parse(invalid.stdout);
      assert.equal(report.outcome, "refused");
      assert.equal(report.error.code, "SCHEMA_INVALID");
      assert.equal(report.target.file, "bad-clock.json");
      assert.ok(report.error.message.includes(`clock.${field}`));
      assert.ok(report.error.message.includes('"5m"'));
      assert.equal(report.result, null);
    }

    writeFileSync(join(root, "wait.js"), `
const builder = await spawn("builder");
const start = now();
const reply = await wait(replied(builder), { name: "reply", timeout: "1s" });
log("reply", reply === null ? "timed out" : "received", "elapsed", now() - start);
`);
    writeFileSync(join(root, "results.json"), '{"events":{"reply":{"arrived":true}},"clock":{"wait":"2s"}}');
    const timedOut = run(["run", "simulate", "wait.js", "--handler", "results.json", "--plain"]);
    assert.equal(timedOut.status, 0, timedOut.stdout + timedOut.stderr);
    assert.match(timedOut.stdout, /Virtual time:\s+1000 ms/);
    assert.match(timedOut.stdout, /reply timed out elapsed 1000/);

    for (const { effect, call, log, table, reply, code, deadlineMs, late, exact, timely, timelyMs, value } of [
      { effect: "turn", call: 'turn(agent, { name: "review", deadline: "1s" })', log: "status",
        table: "turns", reply: { status: "done" }, code: "L4003", deadlineMs: 1000,
        late: "2s", exact: "1s", timely: "500ms", timelyMs: 500, value: "done" },
      { effect: "ask", call: 'ask(agent, { name: "review", schema: { ok: "boolean" }, deadline: "3s", attempts: 2 })', log: "ok",
        table: "asks", reply: [{ ok: "wrong type" }, { ok: true }], code: "L4006", deadlineMs: 3000,
        late: "2s", exact: "1500ms", timely: "1s", timelyMs: 2000, value: true },
    ]) {
      writeFileSync(join(root, "review.js"), `const agent = await spawn("reviewer");\nconst result = await ${call};\nlog(result.${log});\n`);
      for (const delay of [late, exact, timely]) {
        const label = `${effect} with ${delay} per reply`;
        writeFileSync(join(root, "results.json"), JSON.stringify({ [table]: { review: reply }, clock: { [effect]: delay } }));
        const simulated = run(["run", "simulate", "review.js", "--handler", "results.json", "--json"]);
        assert.equal(simulated.status, 0, `${label}: ${simulated.stdout}${simulated.stderr}`);
        assert.equal(simulated.stderr, "", label);
        const { outcome, completeness, result } = JSON.parse(simulated.stdout);
        assert.equal(outcome, "ok", label);
        assert.equal(completeness, "complete", label);
        assert.equal(result.elapsedMs, delay === timely ? timelyMs : deadlineMs, label);
        if (delay === timely) {
          assert.equal(result.outcome, "completed", label);
          assert.deepEqual(result.log, [{ scope: "", values: [value] }], label);
        } else {
          assert.equal(result.outcome, "failed", label);
          assert.equal(result.failure.code, code, label);
          assert.equal(result.failure.step, `/${effect}:review#0`, label);
          assert.deepEqual(result.log, [], label);
        }
      }
    }

    writeFileSync(join(root, "expiry-race.js"), `
const raceResult = await race({
  approval: async () => await checkpoint("approve", "Approve?", { timeout: "1s", onExpiry: "proceed" }),
  fallback: async () => await sleep("8s")
}, { name: "approval-or-fallback" });
log("winner", raceResult.index);
`);
    writeFileSync(join(root, "expiry.json"), '{"checkpoints":{"approve":{"status":"expired"}}}');
    const expired = run(["run", "simulate", "expiry-race.js", "--handler", "expiry.json", "--plain"]);
    assert.equal(expired.status, 0, expired.stdout + expired.stderr);
    assert.match(expired.stdout, /Virtual time:\s+1000 ms/);
    assert.match(expired.stdout, /winner approval/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// Login's migration option is a value flag on the registered command, not a positional.
{
  const providersBefore = new Set(registry.all("auth-provider").map(provider => provider.name));
  await import("@cotal-ai/auth");
  const login = registry.all<Command>("command").find(command => command.name === "login");
  assert.ok(login);
  assert.deepEqual(login.flags?.map(flag => `${flag.name}:${flag.type}`).sort(), [
    "client-id:string", "cloud:boolean", "idp:string", "migrate-from:string", "no-browser:boolean", "plain:boolean",
  ]);
  const parsed = parseCommandArgs(login, ["--migrate-from", "https://old.example/api/auth", "--no-browser", "--plain"]);
  assert.equal(parsed.values["migrate-from"], "https://old.example/api/auth");
  assert.deepEqual(parsed.positionals, []);
  assert.doesNotThrow(() => login.validate?.(parsed));
  assert.throws(() => parseCommandArgs(login, ["--migrate-from"]));
  const discovery = parseCommandArgs(login, ["product.example", "--no-browser", "--plain"]);
  assert.deepEqual(discovery.positionals, ["product.example"]);
  assert.doesNotThrow(() => login.validate?.(discovery));
  for (const flags of [["--cloud"], ["--idp", "https://provider.example/auth"], ["--migrate-from", "https://old.example/auth"]])
    assert.throws(() => login.validate?.(parseCommandArgs(login, ["product.example", ...flags])), /cannot be combined/);
  for (const provider of registry.all("auth-provider")) {
    if (!providersBefore.has(provider.name)) registry.unregister("auth-provider", provider.name);
  }
}

function installed(pkg: string, version = "0.13.1", spec = pkg): InstalledExtension {
  return { pkg, version, spec, commands: [] };
}

function updateRuntime(opts: {
  version?: string;
  extensions?: InstalledExtension[];
  env?: NodeJS.ProcessEnv;
  npm?: (args: string[], inherit?: boolean) => { status: number | null; stdout?: string; stderr?: string; error?: string };
  releaseNpm?: (args: string[]) => { status: number | null; stdout?: string; stderr?: string; error?: string };
  spawn?: (file: string, args: string[], env: NodeJS.ProcessEnv) => { status: number | null; stdout?: string; stderr?: string; error?: string };
  reportRunningManager?: () => Promise<"none" | "legacy">;
  verifyExtension?: UpdateRuntime["verifyExtension"];
  checkout?: boolean;
}) {
  const events: string[] = [];
  const rt: UpdateRuntime = {
    env: opts.env ?? {},
    pid: 101,
    parentPid: 99,
    nodePath: "/node",
    version: () => opts.version ?? "0.13.1",
    reconcile: async () => void events.push("reconcile"),
    refreshConnectors: async () => void events.push("refresh-connectors"),
    refreshClients: async () => (events.push("refresh-clients"), []),
    automaticUpdateAdvice: async () => undefined,
    reportRunningManager: async () => {
      events.push("report-running-manager");
      return await opts.reportRunningManager?.() ?? "none";
    },
    extensions: () => opts.extensions ?? [],
    verifyExtension: opts.verifyExtension ?? (() => "not installed on disk"),
    claimUpdatePass: () => {
      events.push("claim-mutation");
      return () => void events.push("release-mutation");
    },
    claimGlobalUpdate: (root) => {
      events.push(`claim-global:${root}`);
      return () => void events.push(`release-global:${root}`);
    },
    selfArgv: () => ["/node", "/old/cotal.js"],
    checkout: () => opts.checkout ?? false,
    installPrefix: () => undefined,
    npm: (args, inherit) => {
      events.push(`npm:${args.join(" ")}${inherit ? ":inherit" : ""}`);
      if ((args[0] === "view" && args[2] === "--json") || args[0] === "cache") {
        const spec = args[0] === "view" ? args[1] : args[2];
        const at = spec.lastIndexOf("@");
        return { stdout: "", stderr: "", ...opts.releaseNpm?.(args) ?? { status: 0, stdout: JSON.stringify({
          name: spec.slice(0, at), version: spec.slice(at + 1), dist: { tarball: "https://registry.example/package.tgz", integrity: "sha512-fixture" },
        }) } };
      }
      const r = opts.npm?.(args, inherit) ?? { status: 0, stdout: '"0.13.1"' };
      return { stdout: "", stderr: "", ...r };
    },
    npmAsync: async args => rt.npm(args),
    spawn: (file, args, env) => {
      events.push(`spawn:${file} ${args.join(" ")}`);
      const r = opts.spawn?.(file, args, env) ?? { status: 0 };
      return { stdout: "", stderr: "", ...r };
    },
    spawnGlobal: async (root, operation, file, args, env) => {
      events.push(`global:${operation}:${root}:${file} ${args.join(" ")}`);
      const r = operation === "reconcile" ? (opts.spawn?.(file, args, env) ?? { status: 0 }) : { status: 0 };
      return { stdout: "", stderr: "", ...r };
    },
    verifyGlobalEntry: (root, version) => {
      events.push(`verify:${root}:${version}`);
      return `${root}/cotal-ai/dist/cotal.js`;
    },
    out: (message) => void events.push(`out:${message}`),
    err: (message) => void events.push(`err:${message}`),
    stdout: (message) => void events.push(`stdout:${message}`),
    stderr: (message) => void events.push(`stderr:${message}`),
  };
  return { rt, events };
}

async function completionOut(positionals: string[]): Promise<string> {
  let out = "";
  const realWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((s: string) => ((out += s), true)) as typeof process.stdout.write;
  try {
    await complete({ values: {}, positionals, raw: positionals });
  } finally {
    process.stdout.write = realWrite;
  }
  return out;
}

// --- flags parse strictly: strings, booleans, shorts -------------------------------------------
{
  const cmd: Command = {
    kind: "command",
    name: "t",
    summary: "t",
    positionals: "<x>",
    flags: [
      { name: "space", type: "string" },
      { name: "dry-run", type: "boolean" },
      { name: "file", type: "string", short: "f" },
    ],
    run: noop,
  };
  const a = parseCommandArgs(cmd, ["pos1", "--space", "demo", "--dry-run", "-f", "m.yaml", "pos2"]);
  assert.equal(a.values.space, "demo");
  assert.equal(a.values["dry-run"], true);
  assert.equal(a.values.file, "m.yaml");
  assert.deepEqual(a.positionals, ["pos1", "pos2"]);
  assert.deepEqual(a.raw, ["pos1", "--space", "demo", "--dry-run", "-f", "m.yaml", "pos2"]);

  // Unknown flag → ERR_PARSE_ARGS (the dispatcher renders it as a usage error).
  assert.throws(
    () => parseCommandArgs(cmd, ["--nope"]),
    (e: unknown) => String((e as { code?: string }).code).startsWith("ERR_PARSE_ARGS"),
  );
}

// --- a command with no declared positionals rejects strays --------------------------------------
{
  const cmd: Command = { kind: "command", name: "t2", summary: "t", flags: [{ name: "space", type: "string" }], run: noop };
  assert.throws(
    () => parseCommandArgs(cmd, ["stray"]),
    (e: unknown) => String((e as { code?: string }).code).startsWith("ERR_PARSE_ARGS"),
  );
  const a = parseCommandArgs(cmd, ["--space", "demo"]);
  assert.deepEqual(a.positionals, []);
}

// --- rawArgs: verbatim passthrough, flags of OTHER commands never throw -------------------------
{
  const cmd: Command = { kind: "command", name: "t3", summary: "t", rawArgs: true, positionals: "<w…>", run: noop };
  const a = parseCommandArgs(cmd, ["spawn", "--space", ""]);
  assert.deepEqual(a.positionals, ["spawn", "--space", ""]);
  assert.deepEqual(a.values, {});
}

// --- commandUsage: generated line + explicit override -------------------------------------------
{
  const gen: Command = {
    kind: "command",
    name: "t4",
    summary: "t",
    positionals: "<name>",
    flags: [
      { name: "out", type: "string", value: "<path>" },
      { name: "force", type: "boolean" },
      { name: "file", type: "string", short: "f" },
    ],
    run: noop,
  };
  assert.equal(commandUsage(gen), "cotal t4 <name> [--out <path>] [--force] [-f|--file <value>]");
  assert.equal(commandUsage({ ...gen, flagNames: ["out", "file"] }), "cotal t4 <name> [--out <path>] [-f|--file <value>]");
  const over: Command = { ...gen, usage: "custom usage" };
  assert.equal(commandUsage(over), "custom usage");
}

// --- --help reaches rawArgs commands too (feedback), only __-internal is exempt -----------------
{
  const { runCli } = await import("../src/command.js");
  let out = "";
  const realLog = console.log;
  console.log = (s?: unknown) => void (out += `${s}\n`);
  try {
    await runCli(registry, ["feedback", "--help"]);
  } finally {
    console.log = realLog;
  }
  assert.match(out, /\bUsage\b/u, "feedback --help prints its usage heading");
  assert.match(out, /cotal feedback\b/u, "feedback --help prints its command usage");
  assert.ok(!out.includes("Unknown option"), "no usage error above the help");

  const reference = readFileSync(join(import.meta.dirname, "../../../docs/cli-installation.mdx"), "utf8");
  const synopsis = /^## feedback\b[^\n]*\n\n```bash\n([\s\S]*?)^```/m.exec(reference)?.[1];
  assert.ok(synopsis, "the Feedback reference has a command synopsis");
  const forms = synopsis.split(/^cotal feedback /m).slice(1);
  assert.equal(forms.length, 2, "the reference shows public and keyed feedback forms");
  for (const option of ["--severity <severity>", "--area <area>", "--name <name>"]) {
    assert.ok(out.includes(option), `feedback --help shows ${option}`);
    for (const form of forms) assert.ok(form.includes(`[${option}]`), `feedback reference is missing [${option}] in ${form.trim()}`);
  }
}

// --- `version`, `--version` and `-V` print `cotal-ai <semver>` (+ any extensions) -----------------
// (`-v` is refused; the entry smoke covers that, since a refusal exits the process.)
{
  const { runCli } = await import("../src/command.js");
  for (const argv of [["version"], ["--version"], ["-V"]]) {
    let out = "";
    const realLog = console.log;
    console.log = (s?: unknown) => void (out += `${s}\n`);
    try {
      await runCli(registry, argv);
    } finally {
      console.log = realLog;
    }
    // First line is always `cotal-ai <semver>`; any installed extensions follow indented (none in
    // a bare unit env).
    assert.match(out.split("\n")[0], /^cotal-ai \d+\.\d+\.\d+/, `${argv.join(" ")} prints the binary version`);
  }
}

// --- version --json is one envelope; an unreadable extensions manifest makes its list partial -----
// Exercise the version handler here. The built entry suite separately covers overlay dispatch.
{
  const { runCli } = await import("../src/command.js");
  const { extensionsManifestPath } = await import("@cotal-ai/workspace");
  const priorXdg = process.env.XDG_CONFIG_HOME;
  const xdg = mkdtempSync(join(tmpdir(), "cotal-version-json-"));
  process.env.XDG_CONFIG_HOME = xdg;
  const capture = async (argv: string[]) => {
    let out = "";
    const real = process.stdout.write;
    process.stdout.write = ((chunk: string) => ((out += chunk), true)) as typeof process.stdout.write;
    try {
      await runCli(registry, argv);
    } finally {
      process.stdout.write = real;
    }
    return out;
  };
  try {
    const clean = JSON.parse(await capture(["version", "--json"]));
    assert.equal(clean.completeness, "complete", "version --json with a readable manifest is complete");
    assert.deepEqual(clean.warnings, [], "version --json with a readable manifest has no warnings");
    mkdirSync(join(extensionsManifestPath(), ".."), { recursive: true });
    writeFileSync(extensionsManifestPath(), "{ not json");
    const corrupt = JSON.parse(await capture(["version", "--json"]));
    const partialExit = process.exitCode;
    process.exitCode = 0;
    assert.equal(corrupt.result?.version, clean.result.version, "version --json still reports the binary's version");
    assert.equal(corrupt.outcome, "partial", "an unreadable manifest makes the read partial, not empty and complete");
    assert.equal(corrupt.completeness, "partial", "an unreadable manifest makes the extension list partial");
    assert.equal(corrupt.error?.code, "OPERATION_PARTIAL", "a partial read carries OPERATION_PARTIAL");
    assert.equal(partialExit, 4, "a partial read exits 4");
    assert.equal(corrupt.warnings[0]?.code, "EXTENSIONS_UNREADABLE", "an unreadable manifest is named in a warning");
  } finally {
    rmSync(xdg, { recursive: true, force: true });
    if (priorXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = priorXdg;
  }
}

// --- the built executable reaches update's partial inventory report without loading its overlay ---
{
  const root = mkdtempSync(join(tmpdir(), "cotal-update-check-"));
  const config = join(root, "config", "cotal");
  const manifest = join(config, "extensions", "extensions.json");
  const corrupt = "{broken\n";
  mkdirSync(join(config, "extensions"), { recursive: true });
  writeFileSync(manifest, corrupt);
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))),
    HOME: join(root, "home"), COTAL_HOME: join(root, "cotal"), XDG_CONFIG_HOME: join(root, "config"),
    COTAL_NO_UPDATE_CHECK: "1", COTAL_TELEMETRY: "off", NO_COLOR: "1",
  };
  const run = (...words: string[]) => {
    const result = spawnSync(process.execPath, [join(import.meta.dirname, "../../../bin/dist/cotal.js"), ...words], {
      cwd: root, env, encoding: "utf8", timeout: 60_000,
    });
    assert.equal(result.error, undefined);
    assert.equal(readFileSync(manifest, "utf8"), corrupt, "the check never repairs the corrupt manifest");
    assert.deepEqual(readdirSync(config), ["extensions"], "no seed or promotion files are written");
    assert.equal(existsSync(join(env.COTAL_HOME, "trusted-projects-seed.json")), false, "the update invocation does not mark the trust migration attempted");
    assert.deepEqual(readdirSync(join(config, "extensions")), ["extensions.json"]);
    return result;
  };
  try {
    for (const words of [["update", "--check", "--json"], ["update", "--check", "-j"], ["--json", "update", "--check"]]) {
      const result = run(...words);
      assert.equal(result.status, 4, result.stderr || result.stdout);
      assert.equal(result.stderr, "", "JSON has one report and no startup error");
      const report = JSON.parse(result.stdout);
      assert.equal(report.command, "update");
      assert.equal(report.outcome, "partial");
      assert.equal(report.completeness, "partial");
      assert.equal(report.error.code, "OPERATION_PARTIAL");
      assert.equal(report.result.kind, "update-check");
      assert.match(report.result.current, /^\d+\.\d+\.\d+/);
      assert.match(report.result.latest, /^\d+\.\d+\.\d+/);
      assert.equal(report.result.extensions, null);
      assert.equal(report.result.installationChanged, false);
      assert.equal(report.result.processesRestarted, false);
      assert.deepEqual(report.warnings.map((warning: { code: string }) => warning.code), ["EXTENSION_INVENTORY_UNREADABLE", "RECONCILIATION_UNREADABLE"]);
    }
    for (const flags of [[], ["--plain"]]) {
      const result = run("update", "--check", ...flags);
      assert.equal(result.status, 4, result.stderr || result.stdout);
      assert.match(result.stdout, /Running CLI/);
      assert.match(result.stdout, /Registry latest/);
      assert.match(result.stdout, /Inventory unavailable/);
      assert.match(result.stderr, /The extension inventory could not be read/);
    }
    for (const flags of [["--self"], ["--space", "unused"], ["--unknown"]]) {
      const result = run("update", "--check", "--json", ...flags);
      assert.equal(result.status, 1, result.stderr || result.stdout);
      assert.equal(JSON.parse(result.stdout).error.code, "USAGE_INVALID", "check inputs are still validated");
      assert.equal(result.stderr, "");
    }
    for (const flags of [[], ["--self"]]) {
      const result = run("update", ...flags);
      assert.equal(result.status, 1);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /corrupt extensions manifest/, "non-check modes keep strict overlay refusal");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// --- A classified failure sets the exit code its outcome names, with its envelope on --json -------
// The kernel ends the process, so it runs in a child over probe commands: `probe` declares a JSON
// output, `legacy` declares none, and `shadow` declares a global flag's name.
{
  const fixture = join(import.meta.dirname, "output-exit.fixture.ts");
  const sandbox = mkdtempSync(join(tmpdir(), "cotal-output-exit-"));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("COTAL_")));
  const run = (...words: string[]) => runWith({}, ...words);
  const spawnProbe = (extra: Record<string, string>, stdout: "pipe" | number, words: string[]) =>
    spawnSync(process.execPath, [...process.execArgv, fixture, ...words], {
      encoding: "utf8",
      stdio: ["pipe", stdout, "pipe"],
      env: { ...env, COTAL_HOME: join(sandbox, "home"), XDG_CONFIG_HOME: join(sandbox, "cfg"), COTAL_SKIP_CONNECTOR_SEED: "1", NO_COLOR: "1", ...extra },
    });
  const runWith = (extra: Record<string, string>, ...words: string[]) => {
    const r = spawnProbe(extra, "pipe", words);
    const lines = r.stdout.split("\n").filter(Boolean);
    return { status: r.status, stdout: r.stdout, stderr: r.stderr, envelope: lines.length === 1 && lines[0]!.startsWith("{") ? JSON.parse(lines[0]!) : undefined };
  };
  try {
    const ok = run("probe", "--json");
    assert.equal(ok.status, 0, "probe --json exits 0");
    assert.equal(ok.envelope?.outcome, "ok", "probe --json writes one ok envelope");
    assert.equal(ok.envelope?.result?.input, false, "--json implies --no-input");
    assert.equal(run("probe").stdout, "ran input:true\n", "control: without --json or --no-input, input is allowed");
    assert.equal(run("probe", "--no-input").stdout, "ran input:false\n", "--no-input after the command's words disables input");

    const conflict = run("probe", "--json", "--fail", "conflict");
    assert.equal(conflict.status, 2, "a boundary refusal exits 2");
    assert.equal(conflict.envelope?.error?.code, "CONFLICT", "a refusal's envelope carries its stable code");
    assert.deepEqual(conflict.envelope?.error?.cause, { code: "E_LEASE", outcome: "not-executed" }, "a refusal's envelope keeps the native cause");
    assert.deepEqual(conflict.envelope?.target, { space: "s1" }, "a refusal's envelope names its target");
    assert.equal(conflict.stderr, "", "under --json the envelope alone reports a refusal, with nothing on stderr");

    const human = run("probe", "--fail", "conflict");
    assert.equal(human.status, 2, "a refusal without --json exits 2 as well");
    assert.equal(human.stdout, "", "a refusal without --json writes nothing on stdout");
    assert.match(human.stderr, /the lease is held[\s\S]*wait for the holder to release it/u, "a refusal without --json prints its message and remedy on stderr");

    // A stdout the envelope cannot be written to: the text report goes to stderr instead.
    const readOnly = join(sandbox, "read-only");
    writeFileSync(readOnly, "");
    const readOnlyFd = openSync(readOnly, "r");
    try {
      const lost = spawnProbe({}, readOnlyFd, ["probe", "--json", "--fail", "conflict"]);
      assert.equal(lost.status, 2, "a refusal whose envelope cannot be written still exits 2");
      assert.match(lost.stderr, /could not write to stdout[\s\S]*the lease is held[\s\S]*wait for the holder to release it/u, "a refusal whose envelope cannot be written prints its report on stderr");
    } finally {
      closeSync(readOnlyFd);
    }

    const usage = run("probe", "--json", "--fail", "usage");
    assert.equal(usage.status, 1, "a usage refusal raised by the command exits 1");
    assert.equal(usage.envelope?.error?.code, "USAGE_INVALID", "a command's usage refusal keeps its code");

    const partial = run("probe", "-j", "--fail", "partial");
    assert.equal(partial.status, 4, "a partial outcome exits 4");
    assert.deepEqual(partial.envelope?.changed, [{ seat: "a" }], "a partial outcome reports what it changed");

    const failed = run("probe", "--json", "--fail", "failed");
    assert.equal(failed.status, 5, "a failed outcome exits 5");
    assert.equal(failed.envelope?.outcome, "failed", "a failed outcome writes its envelope");

    const plain = run("probe", "--json", "--fail", "plain");
    assert.equal(plain.status, 3, "an unclassified error from a structured command exits 3");
    assert.equal(plain.envelope?.error?.code, "OPERATION_UNKNOWN", "an unclassified error from a structured command is unknown");
    assert.equal(plain.envelope?.error?.message, "socket closed mid-request", "the unknown envelope keeps the error's message");

    // A target the command could not resolve or reach is refused under the refusal's own code, not
    // reported as an unknown outcome.
    const refusal = run("probe", "--json", "--fail", "refusal");
    assert.equal(refusal.status, 2, "a connect refusal from a structured command exits 2");
    assert.equal(refusal.envelope?.error?.code, "TARGET_UNAVAILABLE", "a connect refusal keeps its code");
    assert.equal(refusal.envelope?.error?.message, "can't reach a broker at nats://127.0.0.1:1", "a connect refusal's message drops the mark");
    assert.equal(refusal.envelope?.error?.remedy, "start it with `cotal up`", "a connect refusal's hint is its remedy");
    const target = run("probe", "--json", "--fail", "target");
    assert.equal(target.status, 2, "an unresolvable target exits 2");
    assert.equal(target.envelope?.error?.code, "TARGET_AMBIGUOUS", "an ambiguous target is TARGET_AMBIGUOUS");
    assert.equal(target.envelope?.error?.message, "multiple meshes running: a (/a), b (/b)", "an unresolvable target's message says what was found");
    assert.equal(target.envelope?.error?.remedy, "pick one with `--space <name>` or set a default with `cotal use <name>`", "an unresolvable target's remedy is apart from its message");
    const catalog = run("probe", "--json", "--fail", "catalog");
    assert.equal(catalog.status, 2, "a space catalog that stopped the command exits 2");
    assert.equal(catalog.envelope?.error?.code, "DEPENDENCY_UNAVAILABLE", "a failed catalog refresh is DEPENDENCY_UNAVAILABLE");

    const bogus = run("probe", "--json", "--bogus");
    assert.equal(bogus.status, 1, "a usage error under --json exits 1");
    assert.equal(bogus.envelope?.error?.code, "USAGE_INVALID", "a usage error under --json is one USAGE_INVALID envelope");
    assert.doesNotMatch(bogus.stdout, /usage:/, "a usage error under --json keeps the help text off stdout");
    assert.equal(run("probe", "-aj", "--bogus").envelope?.error?.code, "USAGE_INVALID", "-j inside a group of short flags asks for the usage envelope");

    // A command that declares a global flag's name could receive it only as `--no-color=<value>`.
    const shadowed = runWith({ OUTPUT_EXIT_SHADOW: "1" }, "shadow", "--no-color=red");
    assert.equal(shadowed.status, 1, "a command that declares a global flag is an internal error that exits 1");
    assert.match(shadowed.stderr, /internal error: command "shadow" declares --no-color, which is a global flag/, "the internal error names the command and the flag");
    assert.doesNotMatch(shadowed.stdout, /ran/, "a command that declares a global flag never runs");
    assert.doesNotMatch(runWith({ OUTPUT_EXIT_SHADOW: "1" }, "probe").stdout, /ran/, "a declared global flag stops every command, not only its own");

    const legacy = run("legacy", "--fail", "plain");
    assert.equal(legacy.status, 1, "an unclassified error from a command with no structured output still exits 1");
    assert.equal(run("legacy", "--fail", "failed").status, 5, "a classified failure from a command with no structured output exits by its outcome");
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

// --- a refused manager read becomes the failure its catalog code names -----------------------------
{
  const { readFailure } = await import("../../../packages/workspace/dist/control/index.js");
  // The reply a request nobody answered carries: the deadline the caller waited out.
  const silent = readFailure({ error: "no describe reply from cotal.manager within 3000ms on the ep rail", code: "deadline-exceeded" }, { space: "s" });
  assert.equal(`${silent.outcome}/${silent.code}`, "refused/TARGET_UNAVAILABLE", "an unanswered read is an unavailable target");
  assert.deepEqual(silent.target, { space: "s" }, "a refused read names its target");
  const denied = readFailure({ error: "not permitted", code: "permission-denied" });
  assert.equal(`${denied.outcome}/${denied.code}`, "refused/PERMISSION_DENIED", "a denied read is PERMISSION_DENIED");
  assert.deepEqual(denied.native, { code: "permission-denied" }, "a refused read keeps the endpoint's code as its cause");
  assert.equal(readFailure({ error: "x", code: "unauthenticated" }).code, "AUTH_REQUIRED", "an unauthenticated read needs a sign-in");
  assert.equal(readFailure({ error: "x", code: "contract-mismatch" }).code, "UNSUPPORTED", "a read the manager's contract does not serve is UNSUPPORTED");
  const unreadable = readFailure({ error: "the registry could not be read", code: "failed-precondition" });
  assert.equal(`${unreadable.outcome}/${unreadable.code}`, "refused/LIFECYCLE_BLOCKED", "a failed read precondition is a refusal, not an internal error or an empty roster");
  assert.equal(unreadable.native?.code, "failed-precondition", "the registry refusal keeps the endpoint code");
  const internal = readFailure({ error: "boom", code: "internal" });
  assert.equal(`${internal.outcome}/${internal.code}`, "failed/OPERATION_FAILED", "a read that failed for an unclassified reason is failed, not unknown");
  assert.equal(readFailure({ error: "boom" }).code, "OPERATION_FAILED", "a read failure with no code is failed");
}

// --- a refused operator call to another endpoint names the paired caller file that makes it ------
{
  const { EpEnvelopeError } = await import("@cotal-ai/core");
  const { endpointFailure, withPairedCallerRemedy } = await import("../src/lib/endpoint-errors.js");
  const denied = endpointFailure(new EpEnvelopeError("permission-denied", "refused by the broker", undefined, "not-executed"), { space: "s" }, true);
  const named = withPairedCallerRemedy(denied, "com.example.reviews", { space: "s" });
  assert.equal(`${named.outcome}/${named.code}`, "refused/PERMISSION_DENIED", "naming a paired caller keeps the refusal");
  assert.equal(named.remedy, "issue a caller for com.example.reviews with `cotal auth mint <name> --endpoint com.example.reviews --space s --out <private-file>`, then rerun with --creds <private-file>", "a refused call to another endpoint names the caller file that makes it");
  assert.deepEqual([named.native, named.target], [denied.native, denied.target], "the remedy keeps the native cause and the target");
  assert.equal(withPairedCallerRemedy(denied, "com.example.reviews", { space: "s", server: "nats://127.0.0.1:4333" }).remedy, "issue a caller for com.example.reviews with `cotal auth mint <name> --endpoint com.example.reviews --space s --server nats://127.0.0.1:4333 --out <private-file>`, then rerun with --creds <private-file>", "the caller remedy keeps the --server the call was given");
  assert.equal(withPairedCallerRemedy(denied, "com.example.reviews", { space: "s", server: "nats://h:1 o'k" }).remedy, "issue a caller for com.example.reviews with `cotal auth mint <name> --endpoint com.example.reviews --space s --server 'nats://h:1 o'\\''k' --out <private-file>`, then rerun with --creds <private-file>", "a server a shell would split is quoted in the caller remedy");
  assert.equal(withPairedCallerRemedy(denied, "manager", { space: "s" }).remedy, undefined, "a refused manager call names no caller file, because the operator instrument already requests the manager");
  const unknown = endpointFailure(new Error("lost"), { space: "s" }, true);
  assert.equal(withPairedCallerRemedy(unknown, "com.example.reviews", { space: "s" }), unknown, "only a refusal gains the caller-file remedy");
}

{
  const { EP_ENVELOPE_V } = await import("@cotal-ai/core");
  const { endpointFailure, NativeReplyError } = await import("../src/lib/endpoint-errors.js");
  const detail = { kind: "ai.cotal.manager.absolute-directory-required" };
  const remedy = "pass an absolute path on the manager host";
  const message = "arbitrary remote diagnostic with an argument value";
  const classify = (endpoint: string, command: string, options: {
    detail?: boolean; outcome?: "not-executed" | "executed"; phase?: "invocation" | "target-inspection"; code?: string;
  } = {}) => endpointFailure(new NativeReplyError({
    reply: { v: EP_ENVELOPE_V, id: "request", ok: false, error: {
      code: options.code ?? "failed-precondition", message, ...(options.detail === false ? {} : { details: [detail] }), outcome: options.outcome,
    } }, responder: { endpoint, instanceId: "instance", epoch: 1 },
  }, options.phase ?? "invocation"), { endpoint, command }, true);
  const refused = classify("manager", "resolve-cwd", { outcome: "not-executed" });
  assert.equal(refused.remedy, remedy);
  assert.ok(!JSON.stringify(refused.detail()).includes(message));
  assert.equal(classify("manager", "resolve-cwd", { detail: false, outcome: "not-executed" }).remedy, undefined);
  assert.equal(classify("manager", "resolve-cwd", { outcome: "not-executed", phase: "target-inspection" }).remedy, undefined);
  assert.equal(classify("manager", "resolve-cwd", { outcome: "not-executed", code: "permission-denied" }).remedy, undefined);
  assert.equal(classify("com.example.directory", "resolve-cwd", { outcome: "not-executed" }).remedy, undefined);
  assert.equal(classify("manager", "spawn", { outcome: "not-executed" }).remedy, undefined);
  const unknown = classify("manager", "resolve-cwd");
  assert.equal(unknown.outcome, "unknown");
  assert.notEqual(unknown.remedy, remedy);
  assert.equal(classify("manager", "resolve-cwd", { outcome: "executed" }).outcome, "failed");
}

// --- a contract read no instance answered says so, and names how to start what serves it ----------
// `auth mint --endpoint`, `ep describe` and `ep invoke` read the contract first, and with nothing
// serving the endpoint that read used to end as a failed read with no Next.
{
  const { EP_UNANSWERED, EpEnvelopeError } = await import("@cotal-ai/core");
  const { endpointFailure } = await import("../src/lib/endpoint-errors.js");
  const target = { space: "s", endpoint: "com.example.reviews" };
  const silent = new EpEnvelopeError("deadline-exceeded", "no describe reply from com.example.reviews within 10000ms on the ep rail", [{ kind: EP_UNANSWERED, endpoint: "com.example.reviews", command: "describe", rail: "ep" }]);
  const read = endpointFailure(silent, target, false);
  assert.equal(`${read.outcome}/${read.code}`, "refused/TARGET_UNAVAILABLE", "an unanswered contract read is an unavailable target");
  assert.equal(read.message, "no instance of com.example.reviews answered its contract read, so nothing is serving it or none could be reached", "the refusal says no instance answered");
  assert.equal(read.remedy, "start the service that serves com.example.reviews, then run the command again; `cotal service --space s` lists this space's services", "its Next names how to start what serves it");
  assert.equal(endpointFailure(silent, target, true).outcome, "unknown", "an unanswered call that may have run stays unknown");
  assert.equal(endpointFailure(new EpEnvelopeError("deadline-exceeded", "the closure walk exhausted its budget"), target, false).code, "OPERATION_FAILED", "a deadline without the unanswered marker stays a failed read");
}

// --- a paired caller's issuance intent reads back as `auth mint --endpoint` wrote it --------------
// The mint writes the record `standaloneCallerIntent` returns, and describe and invoke read the file
// back through it. It used to return the endpoint's wire token, which that second read refused.
{
  const { randomUUID } = await import("node:crypto");
  const { mintLifecycleUid, newIdentity } = await import("@cotal-ai/core");
  const { standaloneCallerIntent } = await import("@cotal-ai/workspace");
  const written = standaloneCallerIntent({
    schemaVersion: 1, kind: "endpoint-caller-issuance-intent", requestId: randomUUID(), createdAt: new Date(0).toISOString(), space: "s",
    endpoint: "com.example.reviews", identity: newIdentity().id, owner: "local", lifecycleUid: mintLifecycleUid(), output: "/private/caller.creds",
    channels: [], expiresInSeconds: null, phase: "local-intent-only", secretIncluded: false,
    scope: { source: "fresh-native-resolution", supportedMode: "untargeted-synchronous-ephemeral", owner: "local", responder: { instanceId: mintLifecycleUid(), epoch: 0 }, instancePinned: false,
      commands: [{ command: "echo", class: "ephemeral", capability: "echo", inputDigest: "sha256:in", outputDigest: "sha256:out" }] },
  });
  assert.equal(written.endpoint, "com.example.reviews", "the written intent keeps the dotted endpoint name");
  assert.deepEqual(standaloneCallerIntent(JSON.parse(JSON.stringify(written))), written, "the written intent reads back unchanged");
  assert.throws(() => standaloneCallerIntent({ ...written, endpoint: "com_example_reviews" }), (e: unknown) => isCommandFailure(e) && e.code === "SCHEMA_INVALID" && e.remedy !== undefined, "an intent that records the endpoint's wire token is refused with a remedy");
}

// --- the caller remedy names the space the refused call resolved, not the current one -------------
// `endpoint invoke` reaches this refusal only after a static-auth broker answers and a served
// endpoint is described, so this cell runs without either: it takes the space from the selection
// the invocation makes, builds the remedy with the arguments `invokeCmd` passes, and reads the
// remedy's flags back through the resolver `auth mint` runs.
{
  const { EpEnvelopeError } = await import("@cotal-ai/core");
  const { recordMesh, setCurrent } = await import("@cotal-ai/workspace");
  const { endpointFailure, withPairedCallerRemedy } = await import("../src/lib/endpoint-errors.js");
  const { resolveEndpointSelection } = await import("../src/lib/endpoint-selection.js");
  const { resolveMintTarget } = await import("../src/lib/credential-authority.js");
  const priorHome = process.env.COTAL_HOME, cwd = process.cwd();
  const sandbox = realpathSync(mkdtempSync(join(tmpdir(), "cotal-caller-space-")));
  const servers = { alpha: "nats://127.0.0.1:4301", beta: "nats://127.0.0.1:4302" } as const;
  process.env.COTAL_HOME = join(sandbox, "home");
  try {
    for (const space of ["alpha", "beta"] as const) {
      mkdirSync(join(sandbox, space, ".cotal"), { recursive: true });
      recordMesh({ space, server: servers[space], root: join(sandbox, space), mode: "open", origin: "manual", ts: new Date(0).toISOString() });
    }
    setCurrent("alpha");
    mkdirSync(join(sandbox, "elsewhere"));
    process.chdir(join(sandbox, "elsewhere"));
    // The flags of the remedy a refused `endpoint invoke ep:com.example.reviews <command>` names.
    const remedyFor = (values: { space?: string; server?: string }) => {
      const selection = resolveEndpointSelection("ep:com.example.reviews", values);
      const denied = endpointFailure(new EpEnvelopeError("permission-denied", "refused by the broker", undefined, "not-executed"), { space: selection.space, endpoint: selection.endpoint }, true);
      const remedy = withPairedCallerRemedy(denied, selection.endpoint, { space: selection.space, ...(values.server === undefined ? {} : { server: values.server }) }).remedy ?? "";
      return (name: "space" | "server") => new RegExp(` --${name} (\\S+)`, "u").exec(remedy)?.[1];
    };
    const requested = remedyFor({ space: "beta" });
    assert.equal(requested("space"), "beta", "the caller remedy names the space the refused call resolved, not the current one");
    const minted = resolveMintTarget({ space: requested("space") ?? "" });
    assert.deepEqual([minted.space, minted.root, minted.server], ["beta", join(sandbox, "beta"), servers.beta], "auth mint with the remedy's --space resolves the refused call's root and broker");
    assert.equal(resolveMintTarget({}).space, "alpha", "control: auth mint without --space resolves the current space, which did not refuse");
    const overServer = remedyFor({ space: "beta", server: servers.beta });
    assert.deepEqual([overServer("space"), overServer("server")], ["beta", servers.beta], "the caller remedy keeps the --server the refused call was given");
    const mintedOver = resolveMintTarget({ space: overServer("space") ?? "", server: overServer("server") ?? "" });
    assert.deepEqual([mintedOver.root, mintedOver.server], [join(sandbox, "beta"), servers.beta], "auth mint with the remedy's --space and --server resolves the refused call's root and broker");
  } finally {
    process.chdir(cwd);
    if (priorHome === undefined) delete process.env.COTAL_HOME;
    else process.env.COTAL_HOME = priorHome;
    rmSync(sandbox, { recursive: true, force: true });
  }
}

// --- endpoint init's Next is the check command for the contract it created ------------------------
if (process.platform !== "win32") {
  const cli = displayCmd({ fromAnyFolder: true });
  assert.equal(scaffoldCheckCommand("/run/ep/reviews"), `${cli} endpoint check /run/ep/reviews/contract.json`, "the scaffold's Next names its own contract, not a placeholder");
  assert.equal(scaffoldCheckCommand("/run/it's here"), `${cli} endpoint check '/run/it'\\''s here/contract.json'`, "a scaffold path a shell would split is quoted");
  const { runCli } = await import("../src/command.js");
  const priorXdg = process.env.XDG_CONFIG_HOME;
  const scaffold = realpathSync(mkdtempSync(join(tmpdir(), "cotal-ep-init-")));
  process.env.XDG_CONFIG_HOME = join(scaffold, "cfg");
  const dir = join(scaffold, "it's here");
  try {
    let out = "";
    const real = process.stdout.write;
    process.stdout.write = ((chunk: string) => ((out += chunk), true)) as typeof process.stdout.write;
    try {
      await runCli(registry, ["endpoint", "init", "reviews", "--dir", dir, "--plain"]);
    } finally {
      process.stdout.write = real;
    }
    const expected = scaffoldCheckCommand(dir, "plain");
    assert.ok(expected?.endsWith(" --plain") && out.includes(expected), "endpoint init's Next is the check command for the contract it created");
  } finally {
    if (priorXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = priorXdg;
    rmSync(scaffold, { recursive: true, force: true });
  }
} else {
  assert.equal(scaffoldCheckCommand("C:\\work\\reviewer's copy"), undefined, "Windows does not get a POSIX-quoted scaffold command");
}

// --- up rejects pure flag conflicts before even checking a supplied project root ----------------
{
  const cmd = registry.resolve<Command>("command", "up");
  assert.ok(cmd?.validate, "up declares pre-effect argument validation");
  const missingRoot = join(tmpdir(), "cotal-up-usage-no-project", `${process.pid}-${Date.now()}`);
  for (const flags of [
    ["--json", "--plain"],
    ["--no-manager", "--runtime", "pty", "--json"],
    ["--no-manager", "--max-sessions", "2", "--json"],
    ["--user-auth", "--open", "--json"],
    ["--open", "--idp", "http://127.0.0.1:1", "--json"],
  ]) {
    const parsed = parseCommandArgs(cmd, [...flags, "--root", missingRoot]);
    assert.throws(() => cmd.validate!(parsed), (error: unknown) =>
      isCommandFailure(error) && error.outcome === "refused" && error.code === "USAGE_INVALID" && Boolean(error.remedy),
    `${flags.join(" ")} is classified usage with a remedy before project lookup or preparation`);
  }
}

// --- up refuses a --server with no port, an IPv6 address or a host name, a --host that is no bind host or names
// another address than --server, and a --server that the default bind host does not serve, before
// project lookup ---
{
  const cmd = registry.resolve<Command>("command", "up")!;
  const missingRoot = join(tmpdir(), "cotal-up-address-no-project", `${process.pid}-${Date.now()}`);
  const pair = "put the broker URL, including the intended port, in --server and the matching local IP address alone in --host";
  const refused: [string[], RegExp, string?][] = [
    [["--server", "nats://127.0.0.1"], /^--server names no port/],
    // The example keeps the scheme and port the person chose, and never the host or a credential.
    [["--server", "nats://[::1]:29888"], /^--server names an IPv6 address/, "pass the IP address the local broker listens on, for example --server nats://127.0.0.1:29888"],
    [["--server", "tls://[::1]:29888"], /^--server names an IPv6 address/, "pass the IP address the local broker listens on, for example --server tls://127.0.0.1:29888"],
    [["--server", "nats://u:p@127.0.0.1:29888"], /^--server must not embed credentials/, "pass the IP address the local broker listens on, for example --server nats://127.0.0.1:29888"],
    [["--server", "nats://localhost:4222"], /^--server names the host localhost/, "pass the IP address the local broker listens on, for example --server nats://127.0.0.1:4222"],
    [["--host", "::1"], /^--host names an IPv6 address/],
    [["--host", "[::1]"], /^--host names an IPv6 address/],
    [["--host", "nats://127.0.0.2:29888"], /^--host nats:\/\/127\.0\.0\.2:29888 looks like a URL/, pair],
    [["--host", "127.0.0.2:29888"], /^--host 127\.0\.0\.2:29888 is not a valid bind host/, pair],
    [["--host", "localhost:4222"], /^--host localhost:4222 is not a valid bind host/, pair],
    [["--server", "nats://127.0.0.2:29888", "--host", "127.0.0.3"], /^--host 127\.0\.0\.3 and --server nats:\/\/127\.0\.0\.2:29888 name different addresses/, pair],
    [["--server", "nats://127.0.0.2:4222"], /^--server nats:\/\/127\.0\.0\.2:4222 names 127\.0\.0\.2, and with no --host the broker binds 127\.0\.0\.1/, "pass --host 127.0.0.2 to bind the broker there"],
  ];
  for (const [flags, said, remedy] of refused) {
    assert.throws(() => cmd.validate!(parseCommandArgs(cmd, [...flags, "--root", missingRoot])), (error: unknown) =>
      isCommandFailure(error) && error.code === "USAGE_INVALID" && said.test(error.message) && Boolean(error.remedy) && (remedy === undefined || error.remedy === remedy),
    `${flags.join(" ")} is refused as usage before project lookup`);
  }
  for (const flags of [["--server", "nats://127.0.0.1:4222"], ["--host", "::"], ["--host", "0.0.0.0"], ["--host", "127.0.0.2"], ["--server", "nats://127.0.0.1:4222", "--host", "127.0.0.1"], ["--server", "nats://127.0.0.1:4222", "--host", "0.0.0.0"], ["--server", "nats://127.0.0.2:4222", "--host", "127.0.0.2"]]) {
    assert.throws(() => cmd.validate!(parseCommandArgs(cmd, [...flags, "--root", missingRoot])), (error: unknown) =>
      isCommandFailure(error) && !/names no port|IPv6|--host/.test(error.message),
    `${flags.join(" ")} passes the address checks and stops only at the missing root`);
  }
}

// --- __complete offers declared flag names on a `-` prefix --------------------------------------
{
  const spawnCmd = registry.all<Command>("command").find((c) => c.name === "spawn");
  assert.ok(spawnCmd?.flags?.length, "spawn declares flags");
  const out = await completionOut(["spawn", "--"]);
  assert.ok(out.includes("--space"), "flag completion lists --space");
  assert.match(out, /^--file(?:\t|$)/mu, "flag completion lists the public persona file option");
  assert.doesNotMatch(out, /^--config(?:\t|$)/mu, "flag completion omits the reserved internal spawn option");
  assert.ok(out.trimEnd().endsWith(":nofiles"), "directive is nofiles");
}

// --- an alias completes as its command does; a subcommand alias reaches the completer canonical --
{
  assert.equal(await completionOut(["sp", "--"]), await completionOut(["spawn", "--"]), "sp completes as spawn");
  assert.ok((await completionOut(["sp"])).includes("spawn\t"), "a lone alias is still a word being typed: it offers command names");
  const prefix = await completionOut(["spa"]);
  assert.ok(prefix.includes("spawn\t") && prefix.includes("status\t"), "a prefix offers command names, it never selects one");
}

// --- the cursor's -- prefix differs from a committed end-of-options separator --------------------
{
  for (const words of [["spawn"], ["sp"], ["up"], ["attach"], ["service"], ["service", "stop"], ["service", "status"], ["endpoint"], ["endpoint", "invoke"]]) {
    assert.match(await completionOut([...words, "--"]), /^--space(?:\t|$)/mu, `${words.join(" ")} completes the unfinished -- word as flags`);
    const committed = await completionOut([...words, "--", ""]);
    assert.ok(!/^--/mu.test(committed), `${words.join(" ")} does not offer options after a committed --`);
    assert.ok(committed.trimEnd().endsWith(":nofiles"), `${words.join(" ")} preserves its positional completion directive`);
  }
  const stop = await completionOut(["service", "stop", "--"]);
  const status = await completionOut(["service", "status", "--"]);
  assert.match(stop, /^--with-agents\t/mu, "service stop offers its own flag");
  assert.ok(!/^--with-agents\t/mu.test(status), "service status does not offer stop-only flags");
  assert.match(await completionOut(["up", "--runtime", ""]), /^pty$/mu, "runtime value completion remains available before the separator");
  assert.ok(!/^pty$/mu.test(await completionOut(["up", "--", "--runtime", ""])), "literal words after the separator are not option values");
  assert.match(await completionOut(["up", "--file", "--", "--"]), /^--space\t/mu, "a separator-shaped option value does not end options");
  for (const words of [["up", "--server", ""], ["endpoint", "invoke", "--args", ""]]) {
    const values = await completionOut(words);
    assert.ok(!/^--/mu.test(values), `${words.join(" ")} does not offer option names as a string value`);
    assert.ok(values.trimEnd().endsWith(":nofiles"), "non-file values suppress filename fallback");
  }
}

// --- a seeded package must claim the words its seed entry declares, aliases included -------------
{
  assert.equal(seededCommandsMismatch("@cotal-ai/web", [{ name: "__service-web" }]), undefined, "the web package's hidden service child matches its seed declaration");
  assert.match(seededCommandsMismatch("@cotal-ai/web", [{ name: "__service-web", aliases: ["w"] }]) ?? "", /claiming \[__service-web, w\].*declares \[__service-web\]/, "an undeclared alias of a seeded command passed the seed check");
  assert.match(seededCommandsMismatch("@cotal-ai/web", [{ name: "__service-web" }, { name: "dash" }]) ?? "", /declares \[__service-web\]/, "an undeclared seeded command passed the seed check");
  assert.match(seededCommandsMismatch("@cotal-ai/web", []) ?? "", /declares \[__service-web\]/, "a seeded package that dropped its command passed the seed check");
  assert.equal(seededCommandsMismatch("@example/not-seeded", [{ name: "x", aliases: ["y"] }]), undefined, "a package that is not seeded has no declared words");
}

// --- exact commands and flags-before-positionals stay inside the command grammar -----------------
{
  const exactSend = await completionOut(["send"]);
  assert.equal(registry.all<Command>("command").find((cmd) => cmd.name === "send")?.subcommands?.length ?? 0, 0, "send selects its destination with flags, not legacy dm/msg subcommands");
  assert.ok(exactSend.trimEnd().endsWith(":nofiles"), "send has no positional body candidates or filename fallback");
  assert.ok(!exactSend.includes("spawn\t"), "exact send does not fall back to top-level commands");

  const flaggedSend = await completionOut(["send", "--space", "demo", ""]);
  assert.ok(flaggedSend.trimEnd().endsWith(":nofiles"), "target flags do not turn the message body into legacy subcommands or filenames");
  for (const value of [exactSend, flaggedSend]) assert.ok(!/^(?:dm|msg)\t/mu.test(value), "send does not offer removed subcommands");
  const send = registry.all<Command>("command").find((cmd) => cmd.name === "send")!;
  for (const name of ["to", "channel", "role"]) assert.ok(send.flags?.some((flag) => flag.name === name), `send declares the ${name} destination flag`);
  assert.ok(!flaggedSend.includes("spawn\t"), "flagged send does not fall back to top-level commands");

  const flaggedPersona = await completionOut(["persona", "--space", "demo", ""]);
  assert.ok(/^show$/mu.test(flaggedPersona), "flags before persona subcommands are ignored");
  // The legacy `personas` is hidden, so completion offers nothing for it.
  const flaggedPersonas = await completionOut(["personas", "--space", "demo", ""]);
  assert.ok(!/^show/mu.test(flaggedPersonas), "the hidden legacy personas command completes nothing");

  const exactUp = await completionOut(["up"]);
  assert.ok(exactUp.includes("--space"), "exact flag-only commands offer their flags");
  assert.ok(!exactUp.includes("setup\t"), "exact flag-only commands do not fall back to top-level commands");

  const exactAttach = await completionOut(["attach", ""]);
  assert.ok(exactAttach.includes("--name"), "attach with an empty next word offers flags");

  const attachName = await completionOut(["attach", "--name", ""]);
  assert.ok(!attachName.includes("--space"), "attach --name value completion does not fall back to flags");
  assert.ok(attachName.trimEnd().endsWith(":nofiles"), "attach --name suppresses filename fallback");
}

// --- values the CLI knows offline complete in place of option names ------------------------------
{
  for (const sub of ["get", "set", "unset"]) {
    const keys = await completionOut(["config", sub, ""]);
    assert.ok(["harness", "persona", "detach-key", "color", "editor", "name"].every((key) => new RegExp(`^${key}\t`, "mu").test(keys)) && !/^--/mu.test(keys), `config ${sub} offers the preference keys`);
  }
  const colors = await completionOut(["config", "set", "color", ""]);
  assert.ok(["auto", "always", "never"].every((value) => new RegExp(`^${value}$`, "mu").test(colors)) && colors.trimEnd().endsWith(":nofiles"), "config set color offers its values");
  assert.match(await completionOut(["config", "set", "harness", ""]), /^claude$/mu, "config set harness offers the known harnesses");
  const views = await completionOut(["watch", "--view", ""]);
  assert.ok(["feed", "events", "messages", "roster", "channels", "waiting", "dms", "topology"].every((view) => new RegExp(`^${view}$`, "mu").test(views)) && !/^activity$/mu.test(views), "watch --view offers the views help names");
  assert.equal((await completionOut(["watch", "--server", ""])).trimEnd(), ":nofiles", "watch --server offers no option names as its value");
}

// --- a value that is not a path offers no file names --------------------------------------------
{
  for (const flag of ["--window", "--desc", "--instructions"]) assert.equal((await completionOut(["channel", "set", "ops", flag, ""])).trimEnd(), ":nofiles", `channel set ${flag} offers no file names`);
  assert.equal((await completionOut(["channel", "set", "ops", "--creds", ""])).trimEnd(), ":default", "channel --creds completes from the shell's file names");
}

// --- endpoint describe accepts --refresh and performs a fresh contract fetch ---------------------
{
  const endpoint = registry.all<Command>("command").find((cmd) => cmd.name === "endpoint")!;
  assert.doesNotThrow(() => endpoint.validate?.(parseCommandArgs(endpoint, ["describe", "manager", "--refresh"])));
  endpoint.validate?.(parseCommandArgs(endpoint, ["describe", "manager"]));
  for (const name of ["spawn", "status"]) {
    const usage = registry.all<Command>("command").find((cmd) => cmd.name === name)?.usage ?? "";
    assert.doesNotMatch(usage, /\[(?:persona|agent)\]/u, `${name} writes its optional name as a <placeholder>, never a bare word the census reads as a mode`);
  }
}

// --- update grammar: registered in Setup with target selection -----------------------------------
{
  const cmd = registry.all<Command>("command").find((candidate) => candidate.name === "update");
  assert.equal(cmd?.group, "Setup");
  assert.deepEqual(cmd?.flags?.map((flag) => flag.name), ["auto", "notify", "self", "stop-agents", "check", "json", "plain", "space", "server", "creds", "on"]);
  assert.equal(parseCommandArgs(cmd!, ["--self"]).values.self, true);
  assert.equal(parseCommandArgs(cmd!, ["--on", "inst_0123456789abcdefghijklmnopqrs"]).values.on, "inst_0123456789abcdefghijklmnopqrs", "update takes the manager pin every other manager command takes");
  for (const flags of [["--notify", "--json"], ["--notify", "--plain"], ["--auto", "--json"], ["--auto", "off", "--json"], ["--notify", "on", "--plain"]])
    assert.doesNotThrow(() => validateUpdateArguments(parseCommandArgs(cmd!, flags)));
  assert.throws(
    () => validateUpdateArguments(parseCommandArgs(cmd!, ["--check", "--on", "x"])),
    (e: unknown) => (e as { code?: string }).code === "USAGE_INVALID",
    "--check reads this installation and takes no manager pin",
  );
  assert.throws(
    () => parseCommandArgs(cmd!, ["--unknown"]),
    (e: unknown) => String((e as { code?: string }).code).startsWith("ERR_PARSE_ARGS"),
  );
}

// --- update decisions: full SemVer, coherent first-party replay, report-only third-party ----------
{
  assert.ok(compareSemver("0.13.10", "0.13.9") > 0);
  assert.ok(compareSemver("0.13.2", "0.13.2-rc.1") > 0);
  assert.equal(parseNpmVersion('"0.13.2-rc.1"'), "0.13.2-rc.1");
  assert.throws(() => parseNpmVersion('"0.13"'), /invalid cotal-ai version/);
  // Real npm wraps `view cotal-ai@latest version --json` in a JSON array once the registry holds more
  // than one published version — a bare string only appears with a single version. Accept the array
  // form (the production shape) and take the highest valid semver; reject empty/garbage arrays loudly.
  assert.equal(parseNpmVersion('["0.13.2"]'), "0.13.2");
  assert.equal(parseNpmVersion('["0.13.1","0.13.2"]'), "0.13.2");
  assert.equal(parseNpmVersion('["0.13.2","0.13.10"]'), "0.13.10");
  assert.throws(() => parseNpmVersion("[]"), /invalid cotal-ai version/);
  assert.throws(() => parseNpmVersion('["0.13","not-a-version"]'), /invalid cotal-ai version/);

  const { rt, events } = updateRuntime({
    extensions: [
      installed("@cotal-ai/orca", "0.12.0", "@cotal-ai/orca"),
      installed("@cotal-ai/web", "0.12.0", "@cotal-ai/web"),
      installed("third-party-ext", "1.2.3", "third-party-ext@^1"),
    ],
    npm: (args) => ({ status: 0, stdout: args[0] === "view" ? '"0.13.2"' : "" }),
  });
  assert.equal(await executeUpdate(false, rt), 0, "update replays first-party extensions at the current binary generation");
  const replay = events.find((event) => event.startsWith("spawn:"));
  assert.ok(replay?.includes("ext __update-add @cotal-ai/orca @cotal-ai/orca@0.13.1"));
  assert.equal(events.filter((event) => event.startsWith("spawn:")).length, 1, "seeded web + third-party extension are not operator-replayed");
  assert.ok(
    !events.some((event) => event.startsWith("spawn:") && event.includes("@cotal-ai/web")),
    "the seeded web dashboard is reconciled by the seed pass, never operator-replayed from npm",
  );
  assert.ok(events.some((event) => event.includes("third-party-ext@1.2.3 - not auto-updated")));
  assert.ok(events.indexOf("reconcile") < events.findIndex((event) => event.startsWith("npm:view")), "default reconciles before npm check");
  assert.ok(
    events.indexOf("reconcile") < events.indexOf("refresh-connectors"),
    "update refreshes what connectors installed in their harnesses, after the connectors themselves",
  );
  assert.ok(
    events.findIndex((event) => event.startsWith("spawn:")) < events.indexOf("refresh-clients"),
    "update refreshes client entries after the operator extensions that provide them are replayed",
  );
  assert.ok(
    events.indexOf("release-mutation") < events.indexOf("refresh-clients"),
    "update releases its extension pass before loading client providers, which take that lock",
  );
}

// --- a first-party extension npm's prefix record proves current is verified, not reinstalled -------
// Every `cotal update` used to spawn `ext __update-add` for each recorded extension, and the add deletes
// the installed copy so npm must fetch and install it again: one npm install per extension per run on a
// machine that was already current. Each case writes a real prefix and runs the production check.
{
  const priorXdg = process.env.XDG_CONFIG_HOME;
  const xdg = mkdtempSync(join(tmpdir(), "cotal-update-verify-"));
  process.env.XDG_CONFIG_HOME = xdg;
  const prefix = join(xdg, "cotal", "extensions");
  const pkg = "@cotal-ai/orca";
  const installedDir = join(prefix, "node_modules", "@cotal-ai", "orca");
  const prefixAt = (version: string, onDisk = version): void => {
    rmSync(prefix, { recursive: true, force: true });
    mkdirSync(installedDir, { recursive: true });
    const meta = { name: pkg, version, peerDependencies: { "@cotal-ai/core": "*" } };
    writeFileSync(join(prefix, "package.json"), JSON.stringify({ name: "cotal-extensions", private: true, dependencies: { [pkg]: `^${version}` } }));
    writeFileSync(join(prefix, "package-lock.json"), JSON.stringify({
      name: "cotal-extensions", lockfileVersion: 3,
      packages: { "": { name: "cotal-extensions", dependencies: { [pkg]: `^${version}` } }, [`node_modules/${pkg}`]: meta },
    }));
    writeFileSync(join(installedDir, "package.json"), JSON.stringify({ ...meta, version: onDisk }));
    writeFileSync(join(installedDir, "index.js"), "export {};\n");
  };
  const run = async (entry: InstalledExtension) => {
    const r = updateRuntime({ extensions: [entry], verifyExtension: verifyCurrentExtension });
    assert.equal(await executeUpdate(false, r.rt), 0);
    return { ...r, replays: r.events.filter((event) => event.startsWith("spawn:")) };
  };
  try {
    prefixAt("0.13.1");
    const current = await run(installed(pkg, "0.13.1", `${pkg}@0.13.1`));
    assert.deepEqual(current.replays, [], "an extension recorded and installed at this generation starts no reinstall child");
    assert.ok(current.events.some((event) => event.startsWith("out:") && event.includes(`✓ verified ${pkg}@0.13.1`)), "the kept extension is reported as verified");
    assert.equal(
      realpathSync(join(installedDir, "node_modules", "@cotal-ai", "core")),
      realpathSync(hostPackageDir("@cotal-ai/core")),
      "the kept extension's shared peer is bound to this binary's copy, as its reinstall would bind it",
    );

    for (const [why, setup, entry, reason] of [
      ["recorded at an older version", () => prefixAt("0.13.0"), installed(pkg, "0.13.0", `${pkg}@0.13.0`), "recorded at 0.13.0, not 0.13.1"],
      ["installed at an older version than recorded", () => prefixAt("0.13.1", "0.13.0"), installed(pkg, "0.13.1", `${pkg}@0.13.1`), `node_modules/${pkg} is 0.13.0 on disk and 0.13.1 in the prefix lock`],
      ["missing its package tree", () => { prefixAt("0.13.1"); rmSync(installedDir, { recursive: true }); }, installed(pkg, "0.13.1", `${pkg}@0.13.1`), `node_modules/${pkg} is recorded in the prefix lock but not installed`],
      ["missing its entry file", () => { prefixAt("0.13.1"); rmSync(join(installedDir, "index.js")); }, installed(pkg, "0.13.1", `${pkg}@0.13.1`), "entry file is missing"],
    ] as const) {
      setup();
      const stale = await run(entry);
      assert.equal(stale.replays.length, 1, `an extension ${why} is reinstalled`);
      assert.ok(stale.replays[0].includes(`ext __update-add ${pkg} ${pkg}@0.13.1`), `an extension ${why} is reinstalled at this generation`);
      assert.ok(stale.events.includes(`err:${pkg}: ${reason}; reinstalling`), `the reinstall of an extension ${why} names its reason`);
      assert.ok(!stale.events.some((event) => event.includes("✓ verified")), `an extension ${why} is not reported as verified`);
    }
  } finally {
    rmSync(xdg, { recursive: true, force: true });
    if (priorXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = priorXdg;
  }
}

// --- a connector refresh that fails fails the update ----------------------------------------------
{
  const failing = updateRuntime({});
  failing.rt.refreshConnectors = async (report) => {
    report("Independent plugin: repaired");
    throw new Error("plugin update failed (cotal, /p)");
  };
  const code = await executeUpdate(false, failing.rt);
  assert.equal(code, 1, "a stale harness copy is not reported as a finished update");
  assert.ok(failing.events.some((event) => event.includes("✓ Independent plugin: repaired")));
  assert.ok(failing.events.some((event) => event.includes("✗ connector installs: plugin update failed (cotal, /p)")));
  assert.ok(!failing.events.some((event) => event.includes("✓ connector integrations refreshed")));
}

// --- a running legacy manager is reported, then blocks an update before replay --------------------
{
  const legacy = updateRuntime({ reportRunningManager: async () => "legacy" });
  const code = await executeUpdate(false, legacy.rt);
  assert.ok(legacy.events.includes("report-running-manager"), "the running manager is classified before refusal");
  assert.ok(!legacy.events.includes("reconcile"), "a legacy custody verdict refuses BEFORE the seed store is rewritten");
  assert.ok(!legacy.events.includes("claim-mutation"), "legacy report refuses before extension replay can mutate packages");
  assert.ok(!legacy.events.some((event) => event.startsWith("spawn:")), "legacy report starts no extension replay subprocess");
  assert.equal(code, 1);
}

// --- #5027: the legacy verdict names the cold path past it, not just that this is not a hot update --
{
  const lines: string[] = [];
  printLegacyReport({ custody: "legacy", seats: [{ name: "linkedin-animator", agent: "claude", continuity: "fork" }] }, "alpha", undefined, (line) => lines.push(line));
  assert.ok(lines[0]?.includes("this update is not a hot update"), "the verdict line comes first");
  assert.ok(lines[1]?.includes('space "alpha": 1 seats'), "space and seat count are printed");
  assert.ok(lines[2]?.includes("linkedin-animator: fork"), "each seat's continuity class is printed");
  assert.ok(!lines.some(line => line.includes("cotal down") || line.includes("manager stop --")), "unknown lifecycle commands are not guessed");
  const remote: string[] = [];
  printLegacyReport({ custody: "legacy", seats: [] }, "alpha", "cotal manager stop --space alpha", (line) => remote.push(line), "exact-manager-id");
  assert.ok(remote.some(line => line.includes('Manager exact-manager-id in space "alpha": 0 seats')), "a known Manager is named without treating it as a service instance");
  assert.ok(!remote.some(line => line.includes("cotal manager stop")), "a supplied unverified stop is not advertised as safe");
  assert.ok(remote.some(line => line.includes("0 seats")), "an empty legacy Manager still names its seat count");
  assert.ok(remote.some(line => line.includes("cotal update --self")), "the cold path names the update command");
  assert.ok(remote.some(line => line.includes("original hosting command")), "unknown starters are not guessed");
}

// --- #1879: the continuity refusal carries the workspace renderer's remedy ------------------------
// The resolver's own text is command-agnostic by design ("multiple meshes running: …") and carries
// no recovery. Every other command renders the same error through `renderWorkspaceError`, which adds
// the `--space` / `cotal use` sentence. This one printed the bare text, so a refusal that STANDS
// (several tenants on one root: no running manager to enumerate) left the operator with no next step.
{
  const refused = updateRuntime({
    reportRunningManager: async () => {
      throw new MeshTargetError("ambiguous-target", "/root's broker holds accounts for 2 spaces (a, b) - name one with --space", {
        root: "/root",
        available: ["a", "b"],
      });
    },
  });
  assert.equal(await executeUpdate(false, refused.rt), 1);
  const line = refused.events.find((event) => event.includes("running manager continuity check"));
  assert.ok(line, "the refusal is printed under the continuity-check marker");
  assert.ok(
    line.includes("pick one with `--space <name>` or set a default with `cotal use <name>`"),
    "the standing refusal carries the workspace renderer's remedy sentence",
  );
  assert.ok(!refused.events.includes("reconcile"), "a standing refusal still writes nothing");
  // One marker, not two: the command prints its own `✗` and the rendered line's is dropped.
  assert.equal(line.match(/✗/g)?.length, 1, "the rendered marker is not doubled under the command's own");
}

// --- #1879: several running meshes report each manager's continuity in turn -----------------------
// `update --self` replaces the single `cotal-ai` install every running manager shares. With no
// selector it refused outright (no report at all), and with `--space` it reported one and never
// named the others — a silent partial answer about a machine-wide install.
{
  // A declaration, not a `const` arrow: TypeScript only narrows on a `never` return through a
  // declared function, so the callers below can treat a non-string space as unreachable.
  function ambiguous(): never {
    throw new MeshTargetError("ambiguous-target", "multiple meshes running: alpha (/a), beta (/b)", {
      available: ["alpha (/a)", "beta (/b)"],
      spaces: ["alpha", "beta"],
    });
  }

  // The refusal is CAUGHT rather than allowed to propagate: an implementation that stops enumerating
  // rethrows it, and an uncaught throw would end the suite on a stack trace instead of the assertion
  // that names what was lost. The assertions below are the verdict either way.
  const enumerate = async (
    read: (space: string) => "none" | "legacy",
  ): Promise<{ seen: string[]; verdict?: "none" | "legacy"; threw?: unknown }> => {
    const seen: string[] = [];
    try {
      const verdict = await reportRunningManagers({}, async (flags) => {
        const space = flags.space;
        if (typeof space !== "string") ambiguous();
        seen.push(space);
        return read(space);
      });
      return { seen, verdict };
    } catch (e) {
      return { seen, threw: e };
    }
  };

  const all = await enumerate(() => "none");
  assert.deepEqual(all.seen, ["alpha", "beta"], "every running manager is read, in turn");
  assert.equal(all.threw, undefined, "several running managers are reported rather than refused");
  assert.equal(all.verdict, "none", "all-current custody is not a legacy verdict");

  // A `legacy` verdict on EITHER manager makes the whole run not a hot update, and every manager is
  // still observed before the answer comes back (#1620 stands for all of them, not just the first).
  for (const legacySpace of ["alpha", "beta"]) {
    const mixed = await enumerate((space) => (space === legacySpace ? "legacy" : "none"));
    assert.deepEqual(mixed.seen, ["alpha", "beta"], "a legacy verdict does not stop the remaining managers being observed");
    assert.equal(mixed.verdict, "legacy", `a legacy verdict on ${legacySpace} makes the whole run not a hot update`);
  }

  // Through the command: two managers, one legacy, nothing written.
  let asked = 0;
  const twoManagers = updateRuntime({
    reportRunningManager: () => reportRunningManagers({}, async (flags) => {
      if (typeof flags.space !== "string") ambiguous();
      asked++;
      return flags.space === "beta" ? "legacy" : "none";
    }),
  });
  assert.equal(await executeUpdate(false, twoManagers.rt), 1);
  assert.equal(asked, 2, "both managers are observed before the update answers");
  assert.ok(!twoManagers.events.includes("reconcile"), "a legacy verdict on either manager writes nothing");

  // A selector flag still selects exactly one: the enumeration is the UNSELECTED case only.
  for (const flags of [{ space: "alpha" }, { server: "nats://example:4222" }, { creds: "/c.creds" }]) {
    const one: Array<Record<string, unknown>> = [];
    assert.equal(
      await reportRunningManagers(flags, async (f) => {
        one.push(f);
        return "none";
      }),
      "none",
    );
    assert.deepEqual(one, [flags], "a selected target is read once, exactly as given");
  }
  // And a selected target's refusal still stands rather than fanning out.
  await assert.rejects(
    reportRunningManagers({ space: "alpha" }, async () => ambiguous()),
    /multiple meshes running/,
    "a selected target never enumerates",
  );
}

// --- #2158: a remote user mesh is skipped before the manager-caller mint ------------------------
{
  const { readManagerContinuity } = await import("../src/commands/update.js");
  const { recordMesh, removeMesh } = await import("@cotal-ai/workspace");
  const realHome = process.env.COTAL_HOME;
  const tmpHome = mkdtempSync(join(realpathSync(tmpdir()), "cotal-2158-"));
  const tmpRoot = mkdtempSync(join(realpathSync(tmpdir()), "cotal-2158-root-"));
  process.env.COTAL_HOME = tmpHome;
  try {
    recordMesh({
      space: "hosted",
      server: "nats://127.0.0.1:9",
      mode: "user",
      origin: "manual",
      root: tmpRoot,
      tlsRequired: false,
      userAuth: {
        provider: "cotal",
        remote: true,
        idp: { url: "http://127.0.0.1:9/idp", issuer: "http://127.0.0.1:9/idp", audience: "cotal-mesh" },
        endpoints: { url: "http://127.0.0.1:9/" },
        sentinelCredsPath: join(tmpRoot, "sentinel.creds"),
      },
      ts: new Date().toISOString(),
    });

    let out = "";
    const realLog = console.log;
    console.log = (s?: unknown) => void (out += `${s}\n`);
    let verdict: "none" | "legacy" | undefined;
    let thrown: unknown;
    const started = Date.now();
    try {
      verdict = await readManagerContinuity({ space: "hosted" });
    } catch (e) {
      thrown = e;
    } finally {
      console.log = realLog;
    }
    const elapsedMs = Date.now() - started;

    if (supervisorMayServe("hosted")) {
      // A supervisor on this machine whose command line names no space may be serving "hosted", so
      // the remote entry is read like a local manager's and the read ends at the mint it cannot make.
      assert.notEqual(thrown, undefined, "a remote user mesh a supervisor here may serve is read, not skipped");
      assert.ok(
        out.includes("hosted: a manager for this mesh runs on this machine; reading its custody"),
        "the read names the mesh and says its manager runs on this machine",
      );
    } else {
      assert.equal(thrown, undefined, "#2158: a remote user mesh is skipped before the manager-caller mint");
      assert.equal(verdict, "none", "#2158: a remote user mesh is skipped before the manager-caller mint");
      assert.ok(
        out.includes("hosted: this mesh's manager runs elsewhere; no custody on this machine"),
        "#2158: the skip names the mesh and says its manager runs elsewhere",
      );
    }
    assert.ok(!out.includes("manager-caller"), "#2158: the skip names the mesh and says its manager runs elsewhere");
    assert.ok(
      !out.includes("running manager continuity check"),
      "#2158: the skip names the mesh and says its manager runs elsewhere",
    );
    if (!supervisorMayServe("hosted")) assert.ok(elapsedMs < 1_000, "#2158: the skip reaches no exchange");

    // A remote entry among several running meshes contributes none and does not clear a legacy verdict.
    // A supervisor here that may serve any space reads the remote entry instead, so the cell holds
    // only where none runs.
    function ambiguous2158(): never {
      throw new MeshTargetError("ambiguous-target", "multiple meshes running: alpha (/a), hosted (/h)", {
        available: ["alpha (/a)", "hosted (/h)"],
        spaces: ["alpha", "hosted"],
      });
    }
    if (!supervisorMayServe("hosted")) {
      let out2 = "";
      const realLog2 = console.log;
      console.log = (s?: unknown) => void (out2 += `${s}\n`);
      let verdict2: "none" | "legacy";
      try {
        verdict2 = await reportRunningManagers({}, async (flags) => {
          if (typeof flags.space !== "string") ambiguous2158();
          return flags.space === "hosted" ? readManagerContinuity(flags) : "legacy";
        });
      } finally {
        console.log = realLog2;
      }
      assert.equal(
        verdict2,
        "legacy",
        "#2158: a remote entry among several running meshes contributes none and does not clear a legacy verdict",
      );
      assert.ok(
        out2.includes("hosted: this mesh's manager runs elsewhere; no custody on this machine"),
        "#2158: a remote entry among several running meshes contributes none and does not clear a legacy verdict",
      );
    }
  } finally {
    if (realHome === undefined) delete process.env.COTAL_HOME;
    else process.env.COTAL_HOME = realHome;
    removeMesh("hosted");
  }
}

// --- update --self from a folder whose prepared space never started, and from a folder that holds
// two remote registrations: neither names a manager here, so neither refuses the software update.
// Reproduced on a published 0.105.0 (2026-10-26): `cotal setup --configure-only`, then a bare
// `cotal update --self` in that folder refused with `"<space>" is prepared but not started - start it
// with cotal up`; two Cloud spaces registered with `space add --from` from one folder, nothing
// selected, refused with `multiple meshes running: a (/f), b (/f)` and read neither.
{
  const { readManagerContinuity } = await import("../src/commands/update.js");
  const { recordMesh, recordPreparedSpace, removeMesh, removePreparedSpace } = await import("@cotal-ai/workspace");
  const realHome = process.env.COTAL_HOME, cwd = process.cwd();
  const sandbox = realpathSync(mkdtempSync(join(tmpdir(), "cotal-update-prepared-")));
  process.env.COTAL_HOME = join(sandbox, "home");
  const capture = async (run: () => Promise<"none" | "legacy">) => {
    let out = "";
    const realLog = console.log;
    console.log = (s?: unknown) => void (out += `${s}\n`);
    try { return { verdict: await run(), out }; } finally { console.log = realLog; }
  };
  try {
    // A folder whose space was prepared and never started: no broker, no journal, no manager.
    const prepared = join(sandbox, "prepared");
    mkdirSync(join(prepared, ".cotal", "agents"), { recursive: true });
    recordPreparedSpace({ space: "drafted", root: prepared, ts: new Date(0).toISOString() });
    process.chdir(prepared);
    const inFolder = await capture(() => readManagerContinuity({}));
    assert.equal(inFolder.verdict, "none", "a prepared space that never started holds no custody, so the update proceeds");
    assert.ok(inFolder.out.includes(`drafted: prepared in ${prepared}, not started; no manager running`), "the skip names the prepared space and its folder");
    assert.ok(!inFolder.out.includes("manager-caller"), "the skip reaches no exchange");
    const named = await capture(() => readManagerContinuity({ space: "drafted" }));
    assert.equal(named.verdict, "none", "the same prepared space named with --space holds no custody either");
    process.chdir(cwd);

    // Two remote user meshes registered from one folder: each is read by name and skipped.
    const shared = join(sandbox, "shared");
    mkdirSync(join(shared, ".cotal"), { recursive: true });
    for (const space of ["cloud_a", "cloud_b"]) {
      recordMesh({
        space, server: "nats://127.0.0.1:9", mode: "user", origin: "catalog", catalogOwner: "owner-key", root: shared, tlsRequired: false,
        userAuth: {
          provider: "cotal", remote: true,
          idp: { url: "http://127.0.0.1:9/idp", issuer: "http://127.0.0.1:9/idp", audience: "cotal-mesh" },
          endpoints: { url: "http://127.0.0.1:9/" },
          sentinelCredsPath: join(shared, "sentinel.creds"),
        },
        ts: new Date().toISOString(),
      });
    }
    process.chdir(shared);
    if (supervisorMayServe("cloud_a")) {
      // A supervisor here that may serve any space reads both remote entries instead of skipping them.
      await assert.rejects(reportRunningManagers({}, readManagerContinuity), "a remote registration a supervisor here may serve is read, and the read refuses without its exchange");
      console.log("  ✓ update --self skips a never-started prepared space; a supervisor here reads the folder's remote registrations instead of skipping them");
    } else {
      const pair = await capture(() => reportRunningManagers({}, readManagerContinuity));
      assert.equal(pair.verdict, "none", "two remote registrations in one folder name no manager here, so the update proceeds");
      for (const space of ["cloud_a", "cloud_b"])
        assert.ok(pair.out.includes(`${space}: this mesh's manager runs elsewhere; no custody on this machine`), `${space} is read by name and skipped`);
      assert.ok(pair.out.includes("2 meshes running; reading each manager's continuity"), "the folder's two registrations are enumerated, not refused");
      console.log("  ✓ update --self skips a never-started prepared space and reads a folder's two remote registrations by name");
    }
  } finally {
    process.chdir(cwd);
    removePreparedSpace("drafted");
    for (const space of ["cloud_a", "cloud_b"]) removeMesh(space);
    if (realHome === undefined) delete process.env.COTAL_HOME;
    else process.env.COTAL_HOME = realHome;
    rmSync(sandbox, { recursive: true, force: true });
  }
}

// --- #1620: update observes the running manager BEFORE it rewrites the global seed store ----------
// `rt.reconcile()` is `runSeed({force: true})` — it rewrites the operator-global seed store,
// manifest and npm prefix. Running it before the continuity check meant an `update --self` against
// an older mesh migrated the machine and only THEN failed the check, leaving it migrated by a run
// that refused to proceed. Observation is a pure read and must come first.
{
  const failedCheck = updateRuntime({
    reportRunningManager: async () => { throw new Error("stream not found"); },
  });
  assert.equal(await executeUpdate(false, failedCheck.rt), 1);
  assert.ok(
    !failedCheck.events.includes("reconcile"),
    "a failed running-manager observation must leave the global seed store untouched",
  );

  const ordered = updateRuntime({});
  assert.equal(await executeUpdate(false, ordered.rt), 0);
  const observed = ordered.events.indexOf("report-running-manager");
  const wrote = ordered.events.indexOf("reconcile");
  assert.ok(observed !== -1 && wrote !== -1, "both the observation and the seed write happen on a clean update");
  assert.ok(observed < wrote, "the running-manager observation precedes the seed store rewrite");
}

// --- Registry metadata is advisory; extension failures continue and aggregate ------------------
{
  const malformed = updateRuntime({ npm: () => ({ status: 0, stdout: "not-json" }) });
  assert.equal(await executeUpdate(false, malformed.rt), 0);
  assert.ok(malformed.events.includes("reconcile"));
  assert.ok(malformed.events.some((event) => /Registry latest:\s+not established/.test(event)));

  const attempted: string[] = [];
  const continued = updateRuntime({
    extensions: [installed("@cotal-ai/orca"), installed("@cotal-ai/cmux")],
    spawn: (_file, args) => {
      attempted.push(args[args.indexOf("__update-add") + 1]);
      return args.includes("@cotal-ai/orca") ? { status: 1, stderr: "orca failed" } : { status: 0 };
    },
  });
  assert.equal(await executeUpdate(false, continued.rt), 1);
  assert.deepEqual(attempted, ["@cotal-ai/orca", "@cotal-ai/cmux"]);

  const abnormalAttempts: string[] = [];
  const abnormal = updateRuntime({
    extensions: [installed("@cotal-ai/orca"), installed("@cotal-ai/cmux")],
    spawn: (_file, args) => {
      abnormalAttempts.push(args[args.indexOf("__update-add") + 1]);
      return { status: null, error: "wrapper terminated" };
    },
  });
  assert.equal(await executeUpdate(false, abnormal.rt), 1);
  assert.deepEqual(abnormalAttempts, ["@cotal-ai/orca"], "abnormal wrapper death aborts later replays");

  const stopped = updateRuntime({ extensions: [installed("@cotal-ai/orca")] });
  stopped.rt.reconcile = async () => { throw new Error("seed interrupted"); };
  assert.equal(await executeUpdate(false, stopped.rt), 1);
  assert.ok(!stopped.events.some((event) => event.startsWith("spawn:")), "seed failure blocks later prefix mutation");
  assert.ok(!stopped.events.includes("refresh-clients"), "a failed update leaves the client entries alone");

  const clientFails = updateRuntime({ extensions: [installed("@cotal-ai/orca")] });
  clientFails.rt.refreshClients = async () => { throw new Error("T3 Code settings are not valid JSON"); };
  assert.equal(await executeUpdate(false, clientFails.rt), 1, "a client entry Cotal cannot update fails the command");
}

// --- one mutation claim linearizes the whole operator pass through the default npm check ----------
{
  const priorXdg = process.env.XDG_CONFIG_HOME;
  const xdg = mkdtempSync(join(tmpdir(), "cotal-update-lock-"));
  process.env.XDG_CONFIG_HOME = xdg;
  let blocked = 0;
  try {
    const concurrent = updateRuntime({
      extensions: [installed("@cotal-ai/orca")],
      spawn: () => {
        assert.throws(() => claimExtensionMutation(), /another extension update or mutation is in progress/);
        blocked++;
        return { status: 0 };
      },
      npm: () => {
        assert.throws(() => claimExtensionMutation(), /another extension update or mutation is in progress/);
        blocked++;
        return { status: 0, stdout: '"0.13.1"' };
      },
    });
    concurrent.rt.claimUpdatePass = claimExtensionUpdatePass;
    assert.equal(await executeUpdate(false, concurrent.rt), 0);
    assert.equal(blocked, 2, "concurrent mutations are excluded during replay and metadata check");
    const after = claimExtensionMutation();
    after();
  } finally {
    rmSync(xdg, { recursive: true, force: true });
    if (priorXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = priorXdg;
  }
}

// --- #6230: release metadata does not establish archive availability ---------------------------
{
  const version = "0.13.2";
  const manifests: Record<string, Record<string, unknown>> = {
    "cotal-ai": { dependencies: { "@cotal-ai/cli": version }, devDependencies: { "@cotal-ai/test-only": version } },
    "@cotal-ai/cli": { dependencies: { "@cotal-ai/core": version }, optionalDependencies: { "@cotal-ai/optional": version } },
    "@cotal-ai/core": { peerDependencies: { "@cotal-ai/cli": ">=0.1.0" } },
    "@cotal-ai/optional": {},
  };
  for (const scenario of ["ready", "ready-array", "empty-array", "multiple-array", "null-array", "nested-array", "array-wrong-version", "array-missing-integrity", "root-404", "transitive-404", "metadata-404", "target-missing", "date-summary", "date-detail", "date-metadata", "invalid-json", "wrong-version", "missing-integrity", "skewed-dependency", "integrity", "unauthorized", "unstructured", "connection-refused", "unsafe-code"] as const) {
    const downloaded: string[] = [], caches = new Set<string>();
    const fixture = updateRuntime({
      npm: (args) => ({ status: 0, stdout: args[0] === "view" ? JSON.stringify(version) : "/global/node_modules" }),
      releaseNpm: (args) => {
        assert.ok(args.includes("--fetch-retries=2") && args.includes("--fetch-retry-mintimeout=1000") && args.includes("--fetch-retry-maxtimeout=2000") && args.includes("--fetch-timeout=15000"), "registry reads retry with bounded short backoff");
        const cache = args[args.indexOf("--cache") + 1];
        assert.ok(existsSync(cache)); caches.add(cache);
        const spec = args[0] === "view" ? args[1] : args[2];
        const name = spec.slice(0, spec.lastIndexOf("@"));
        const requestedVersion = spec.slice(spec.lastIndexOf("@") + 1);
        assert.ok(Object.hasOwn(manifests, name), "only runtime first-party dependencies are queried");
        if (args[0] === "cache") {
          const specs = args.slice(2).filter(arg => !arg.startsWith("--"));
          // --cache's directory is a value, not an archive spec.
          downloaded.push(...specs.filter(spec => spec !== cache));
          assert.ok(args.includes("--ignore-scripts"));
          if (specs.some(spec => (scenario === "root-404" && spec.startsWith("cotal-ai@")) || (scenario === "transitive-404" && spec.startsWith("@cotal-ai/core@"))))
            return { status: 1, stdout: JSON.stringify({ error: { code: "E404" } }) };
          if (scenario === "integrity" || scenario === "unauthorized") return { status: 1, stdout: JSON.stringify({ error: { code: scenario === "integrity" ? "EINTEGRITY" : "E401" } }) };
          if (scenario === "target-missing") return { status: 1, stdout: JSON.stringify({ error: { code: "ETARGET" } }) };
          if (scenario === "date-summary" || scenario === "date-detail") return { status: 1, stdout: JSON.stringify({ error: { code: "ETARGET", [scenario === "date-summary" ? "summary" : "detail"]: `No matching version found for ${spec} with a date before 1/1/2020.` } }) };
          if (scenario === "unstructured") return { status: 1, stderr: "npm error code E404" };
          return { status: 0 };
        }
        if (name === "@cotal-ai/cli" && ["connection-refused", "unsafe-code"].includes(scenario)) return { status: 1, stdout: JSON.stringify({ error: { code: scenario === "connection-refused" ? "ECONNREFUSED" : "E401\nsecret-token", summary: "https://user:secret@registry.example/?token=secret" } }), stderr: "npm error secret-token" };
        if (scenario === "date-metadata") return { status: 1, stdout: JSON.stringify({ error: { code: "ETARGET", summary: `No matching version found for ${spec} with a date before 1/1/2020.` } }) };
        if (name === "@cotal-ai/core" && scenario === "metadata-404") return { status: 1, stdout: JSON.stringify({ error: { code: "E404", summary: "Not Found - GET https://user:secret@registry.example/private-key/@cotal-ai%2fcore?token=secret - Not found" } }) };
        if (name === "@cotal-ai/core" && scenario === "invalid-json") return { status: 0, stdout: "not json" };
        const metadata = {
          name, version: scenario === "wrong-version" || scenario === "array-wrong-version" ? "0.13.3" : requestedVersion,
          dist: { tarball: "https://registry.example/package.tgz", ...(["missing-integrity", "array-missing-integrity"].includes(scenario) ? {} : { integrity: "sha512-fixture" }) },
          ...JSON.parse(JSON.stringify(manifests[name]).replaceAll(version, requestedVersion)),
          ...(scenario === "skewed-dependency" ? { dependencies: { "@cotal-ai/core": "0.13.1" } } : {}),
        };
        const payload = scenario === "empty-array" ? [] : scenario === "multiple-array" ? [metadata, metadata]
          : scenario === "null-array" ? [null] : scenario === "nested-array" ? [[metadata]]
          : scenario === "ready-array" || scenario.startsWith("array-") ? [metadata] : metadata;
        return { status: 0, stdout: JSON.stringify(payload) };
      },
    });
    let now = 0, waits = 0;
    fixture.rt.now = () => now;
    fixture.rt.sleep = async milliseconds => { now += milliseconds; waits++; };
    const arriving = ["root-404", "transitive-404", "metadata-404", "target-missing"].includes(scenario);
    const ready = scenario === "ready" || scenario === "ready-array";
    assert.equal(await executeUpdate(true, fixture.rt), ready || arriving ? 0 : 1, scenario);
    // The target's check makes a cache per attempt, 41 while its release is arriving and one otherwise, and the rollback release's check, which runs beside it, makes one.
    const expectedCaches = (arriving ? 41 : 1) + 1;
    assert.equal(caches.size, expectedCaches, `${scenario}: ${caches.size} private preflight caches were made, expected ${expectedCaches}`);
    const left = [...caches].filter(cache => existsSync(cache));
    assert.deepEqual(left, [], `${scenario}: every private preflight cache is removed; ${left.length} of ${caches.size} remain`);
    assert.equal(waits, arriving ? 40 : 0, "only structured missing release data waits, for ten minutes total");
    if (ready) {
      // The target's and the rollback release's checks run beside each other, so which group starts first is not fixed.
      assert.deepEqual([...downloaded].sort(), [version, "0.13.1"].flatMap(release => Object.keys(manifests).map(name => `${name}@${release}`)).sort(), "target and rollback transitive and optional archives are fetched once, despite peer cycles");
      assert.equal(fixture.events.filter(event => event.startsWith("npm:cache add")).length, 2, "one bounded archive batch per four-package release replaces repeated npm startup");
      const lastFetch = fixture.events.findLastIndex(event => event.startsWith("npm:cache add"));
      assert.ok(lastFetch < fixture.events.findIndex(event => event.startsWith("claim-global:")), "readiness precedes global mutation custody");
    } else {
      assert.ok(!fixture.events.some(event => /^(global:|claim-global:|reconcile|refresh-connectors)/.test(event)), "refusal starts no installation or reconciliation");
      const error = fixture.events.filter(event => event.startsWith(arriving ? "out:" : "err:")).join("\n");
      if (arriving) {
        assert.ok(error.includes("Waiting for cotal-ai@0.13.2") && error.includes("Keeping cotal-ai@0.13.1"), error);
        if (scenario === "metadata-404") {
          assert.match(error, /npm E404 from https:\/\/registry\.example\)/);
          assert.doesNotMatch(error, /secret|private-key/);
        }
      } else if (scenario.startsWith("date-")) {
        assert.match(error, /min-release-age.*before.*Adjust that date filter/);
        assert.doesNotMatch(error, /still reaching the registry|again in a few minutes/);
      } else {
        assert.ok(error.includes("update preflight failed") && error.includes("Correct the reported failure"), error);
        assert.doesNotMatch(error, /still reaching|in a few minutes/);
        if (scenario === "connection-refused") assert.match(error, /ECONNREFUSED: registry connection refused.*@cotal-ai:registry.*\.npmrc/);
        if (scenario === "integrity") assert.match(error, /npm EINTEGRITY/);
        if (scenario === "unauthorized") assert.match(error, /npm E401/);
        assert.doesNotMatch(error, /secret-token|user:secret|token=secret/);
      }
      assert.ok(!error.includes("npm error code E404"), "raw npm errors are not the user-facing diagnostic");
    }
  }
}

// Real npm can read the root package while a scoped registry refuses every connection.
{
  const result = spawnSync(process.execPath, [join(import.meta.dirname, "../../../bin/smoke/update-registry-arrival.smoke.mjs"), "closed-scope"], { encoding: "utf8", timeout: 90_000 });
  assert.equal(result.status, 0, result.stdout + result.stderr);
}

// A reachable scoped mirror can serve one first-party package and return HTTP 404 for another.
{
  const root = mkdtempSync(join(tmpdir(), "cotal-scoped-404-"));
  const version = "0.13.2", npmrc = join(root, "mirror.npmrc");
  const requests: string[] = [];
  const mirror = createServer((request, response) => {
    const path = decodeURIComponent(request.url ?? "");
    requests.push(path);
    response.setHeader("content-type", "application/json");
    if (path !== "/@cotal-ai/cli") return response.writeHead(404).end('{"error":"Not found"}');
    response.end(JSON.stringify({ name: "@cotal-ai/cli", "dist-tags": { latest: version }, versions: {
      [version]: { name: "@cotal-ai/cli", version, dist: { tarball: "https://registry.invalid/cli.tgz", integrity: "sha512-fixture" } },
    } }));
  });
  try {
    await once(mirror.listen(0, "127.0.0.1"), "listening");
    const address = mirror.address();
    assert.ok(address && typeof address !== "string");
    const origin = `http://127.0.0.1:${address.port}`;
    const config = `@cotal-ai:registry=${origin}/\n`;
    writeFileSync(npmrc, config);
    const fixture = updateRuntime({
      npm: args => ({ status: 0, stdout: args[0] === "view" ? JSON.stringify(version) : "/global/node_modules" }),
      releaseNpm: () => ({ status: 0, stdout: JSON.stringify({ name: "cotal-ai", version, dependencies: { "@cotal-ai/cli": version, "@cotal-ai/core": version }, dist: { tarball: "https://registry.invalid/root.tgz", integrity: "sha512-fixture" } }) }),
    });
    fixture.rt.npmAsync = (args, cache) => args[1].startsWith("@cotal-ai/")
      ? runNpmAsync([...args, "--userconfig", npmrc], cache) : Promise.resolve(fixture.rt.npm(args));
    let clock = 0;
    fixture.rt.now = () => clock;
    fixture.rt.sleep = async () => { clock += 600_000; };
    assert.equal(await executeUpdate(true, fixture.rt), 0);
    assert.deepEqual(requests.sort(), ["/@cotal-ai/cli", "/@cotal-ai/cli", "/@cotal-ai/core", "/@cotal-ai/core"]);
    const output = fixture.events.filter(event => event.startsWith("out:"));
    const diagnostic = `@cotal-ai/core@${version} was not found (npm E404 from ${origin}). Check @cotal-ai:registry in .npmrc`;
    assert.ok(output.some(line => line.startsWith("out:Waiting for ") && line.includes(diagnostic)), output.join("\n"));
    assert.ok(output.at(-1)?.includes(`${diagnostic}. Keeping cotal-ai@0.13.1; no global install was attempted.`), output.join("\n"));
    assert.ok(!fixture.events.some(event => /^(global:|claim-global:|reconcile|refresh-connectors)/.test(event)));
    assert.equal(readFileSync(npmrc, "utf8"), config);
  } finally {
    await new Promise<void>(done => mirror.close(() => done()));
    rmSync(root, { recursive: true, force: true });
  }
}

// A listed release that becomes downloadable during the wait installs through the normal path.
{
  let clock = 0, attempts = 0;
  const fixture = updateRuntime({
    npm: args => ({ status: 0, stdout: args[0] === "view" ? '"0.13.2"' : "/global/node_modules" }),
    releaseNpm: args => {
      // Only the target is still arriving. The release being left is installed, so the registry serves it, and its check runs beside the target's.
      if (args[0] === "cache") return args[2].endsWith("@0.13.2") && ++attempts < 3 ? { status: 1, stdout: JSON.stringify({ error: { code: "E404" } }) } : { status: 0 };
      const spec = args[1], at = spec.lastIndexOf("@");
      return { status: 0, stdout: JSON.stringify({ name: spec.slice(0, at), version: spec.slice(at + 1), dist: { tarball: "https://registry.example/package.tgz", integrity: "sha512-fixture" } }) };
    },
  });
  fixture.rt.now = () => clock;
  fixture.rt.sleep = async milliseconds => { clock += milliseconds; };
  const status = await executeUpdate(true, fixture.rt);
  assert.equal(status, 0, `a listed release that becomes downloadable during the wait: the update returned ${status}\n${fixture.events.filter(event => event.startsWith("err:")).join("\n")}`);
  assert.equal(clock, 30_000, "the target's two refused attempts wait fifteen seconds each");
  assert.ok(fixture.events.some(event => event.startsWith("global:install:")), "arrival continues into the unchanged installer");
  assert.ok(fixture.events.some(event => event.includes("Waiting for cotal-ai@0.13.2")));
  assert.ok(!fixture.events.some(event => event.includes("Keeping cotal-ai@0.13.1")));
}

// Connectivity loss before replacement is an unchanged result, never release propagation.
for (const code of ["ENETUNREACH", "EHOSTUNREACH", "ENETDOWN", "EHOSTDOWN", "ECONNRESET", "ECONNREFUSED", "ECONNABORTED", "ETIMEDOUT", "ESOCKETTIMEDOUT", "EAI_AGAIN", "ENOTFOUND", "EACCES", "E401", "EINTEGRITY", "ENOENT"]) {
  for (const phase of ["metadata", "archive", "closure", "staging", "preflight"]) {
    const offline = !["EACCES", "E401", "EINTEGRITY", "ENOENT"].includes(code) && phase !== "preflight";
    const failed = { status: 1, stdout: JSON.stringify({ error: { code } }), stderr: `npm error code ${code}\nnpm error private registry details` };
    const fixture = updateRuntime({
      npm: args => args[0] === "install" && phase === "closure" ? failed : { status: 0, stdout: args[0] === "view" ? '"0.13.2"' : "/global/node_modules" },
      releaseNpm: args => {
        if (phase === "metadata" || phase === "archive" && args[0] === "cache") return failed;
        const spec = args[0] === "view" ? args[1] : args[2], at = spec.lastIndexOf("@");
        return { status: 0, stdout: JSON.stringify({ name: spec.slice(0, at), version: spec.slice(at + 1), dist: { tarball: "https://registry.example/package.tgz", integrity: "sha512-fixture" } }) };
      },
    });
    if (phase === "closure") fixture.rt.extensions = () => [{ pkg: "@cotal-ai/web", version: "0.13.1", spec: "@cotal-ai/web@0.13.1", commands: [] }];
    if (phase === "staging" || phase === "preflight") fixture.rt.prepareExecution = async () => {
      if (phase === "staging") throw new Error(`target staging failed: ${failed.stderr}`);
      return { entry: "/target/cotal.js", journal: "/target/journal", async preflight() { throw new Error(failed.stderr); }, publish() {}, restore() {}, verify() {}, discard() { fixture.events.push("discard"); } };
    };
    assert.equal(await executeUpdate(true, fixture.rt), offline ? 0 : 1, `${phase}: ${code}`);
    assert.ok(!fixture.events.some(event => /^(global:|reconcile|refresh-connectors)/.test(event)), "no installed replacement or reconcile begins");
    const output = fixture.events.filter(event => /^(out:|err:)/.test(event)).join("\n");
    if (offline) {
      assert.match(output, /The registry cannot be reached; nothing was changed\./);
      assert.doesNotMatch(output, /npm error|update preflight failed|still reaching|staged pre-install check refused/);
    } else assert.doesNotMatch(output, /The registry cannot be reached/);
    if (phase === "staging" || phase === "preflight") assert.ok(fixture.events.some(event => event.startsWith("release-global:")), "failed preparation releases global reservation");
    if (phase === "preflight") assert.ok(fixture.events.includes("discard"), "a prepared target failing its checks is still discarded and refused");
  }
}

// A staged rollback already retains the complete previous graph and needs no registry copy.
{
  const fixture = updateRuntime({
    npm: args => ({ status: 0, stdout: args[0] === "view" ? '"0.13.2"' : "/global/node_modules" }),
    releaseNpm: args => {
      const spec = args[0] === "view" ? args[1] : args[2];
      assert.ok(!spec.endsWith("@0.13.1"), "retained rollback must not request previous archives");
      return { status: 0, stdout: JSON.stringify({ name: "cotal-ai", version: "0.13.2", dist: { tarball: "https://registry.example/package.tgz", integrity: "sha512-fixture" } }) };
    },
  });
  let selectedChecks = 0;
  fixture.rt.prepareExecution = async () => ({ entry: "/global/node_modules/cotal-ai/dist/cotal.js", journal: "/private/execution.json", async preflight() {}, publish() {}, restore() {}, verify() { selectedChecks++; } });
  assert.equal(await executeUpdate(true, fixture.rt), 0);
  assert.equal(selectedChecks, 2, "selected launcher is verified before and after target reconciliation");
  assert.ok(!fixture.events.some(event => event.startsWith("global:install:")), "npm must not reify the live package for staged publication");
  assert.ok(fixture.events.some(event => event.includes("installing cotal-ai@0.13.2 beside the running version; this 0.13.1 process stays loaded until the new version is verified")));
  assert.ok(fixture.events.some(event => /✓ new version installed and verified \(\d+\.\d s\)/.test(event)));
  assert.ok(fixture.events.some(event => event.includes("Switching to cotal-ai@0.13.2")));
  assert.ok(fixture.events.some(event => event.includes("✓ cotal-ai@0.13.2 in use and reconciled")));
  assert.ok(!fixture.events.some(event => event.includes("installed globally") || event.includes("into npm's global installation")));
}

// A snapshot refusal must discard the verified but unpublished generation on every attempt.
{
  const priorXdg = process.env.XDG_CONFIG_HOME;
  const xdg = mkdtempSync(join(tmpdir(), "cotal-staged-snapshot-refusal-"));
  process.env.XDG_CONFIG_HOME = xdg;
  mkdirSync(join(xdg, "cotal", "seed"), { recursive: true, mode: 0o700 });
  const blocked = join(xdg, "cotal", "extensions");
  writeFileSync(blocked, "not a directory");
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const stage = join(xdg, `unpublished-${attempt}`);
      const fixture = updateRuntime({ npm: args => ({ status: 0, stdout: args[0] === "view" ? '"0.13.2"' : "/global/node_modules" }) });
      let discarded = 0, published = 0, released = 0;
      fixture.rt.prepareExecution = async () => {
        mkdirSync(stage, { mode: 0o700 });
        return {
          entry: "/global/node_modules/cotal-ai/dist/cotal.js", journal: "/private/execution.json",
          async preflight() {}, verify() {}, restore() {},
          publish() { published++; },
          discard() { discarded++; rmSync(stage, { recursive: true }); },
        };
      };
      fixture.rt.prepareReplacement = async () => async () => { released++; };
      assert.equal(await executeUpdate(true, fixture.rt), 1);
      assert.equal(discarded, 1);
      assert.equal(existsSync(stage), false, "unpublished generation is removed after snapshot refusal");
      assert.equal(published, 0);
      assert.equal(released, 1);
      assert.ok(fixture.events.some(event => event.includes("update snapshot refused:")));
      assert.equal(readUpdateRecovery(), undefined);
      assert.equal(readFileSync(blocked, "utf8"), "not a directory");
    }
  } finally {
    rmSync(xdg, { recursive: true, force: true });
    if (priorXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = priorXdg;
  }
}

// Staged verification loads the live extension config, so rollback restores its snapshot first.
{
  const priorXdg = process.env.XDG_CONFIG_HOME;
  const xdg = mkdtempSync(join(tmpdir(), "cotal-staged-config-rollback-"));
  process.env.XDG_CONFIG_HOME = xdg;
  const extensions = join(xdg, "cotal", "extensions");
  mkdirSync(extensions, { recursive: true });
  const manifest = join(extensions, "extensions.json"), original = '{"extensions":[]}';
  writeFileSync(manifest, original);
  try {
    const fixture = updateRuntime({ npm: args => ({ status: 0, stdout: args[0] === "view" ? '"0.13.2"' : "/global/node_modules" }) });
    fixture.rt.prepareExecution = async () => ({
      entry: "/global/node_modules/cotal-ai/dist/cotal.js", journal: "/private/execution.json",
      async preflight() {},
      publish() { writeFileSync(manifest, "{"); },
      restore() {},
      verify() { JSON.parse(readFileSync(manifest, "utf8")); },
    });
    assert.equal(await executeUpdate(true, fixture.rt), 1);
    assert.equal(readFileSync(manifest, "utf8"), original, "captured config is restored before previous-generation verification");
    assert.equal(readUpdateRecovery(), undefined, "successful rollback clears recovery");
    assert.ok(fixture.events.some(event => event.includes("was restored and reconciled")));
  } finally {
    clearUpdateRecovery();
    rmSync(xdg, { recursive: true, force: true });
    if (priorXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = priorXdg;
  }
}

// If the journal disappears before the restore child runs, do not claim automatic updates are paused.
{
  const fixture = updateRuntime({ npm: args => ({ status: 0, stdout: args[0] === "view" ? '"0.13.2"' : "/global/node_modules" }) });
  let restoring = false;
  fixture.rt.prepareExecution = async () => ({
    entry: "/global/node_modules/cotal-ai/dist/cotal.js", journal: "/private/execution.json",
    async preflight() {}, publish() {}, restore() { restoring = true; },
    verify() { if (!restoring) throw new Error("target verification failed"); },
  });
  fixture.rt.prepareReplacement = async () => {
    if (restoring) clearUpdateRecovery();
    return async () => {};
  };
  assert.equal(await executeUpdate(true, fixture.rt), 1);
  assert.equal(readUpdateRecovery(), undefined);
  const error = fixture.events.filter(event => event.startsWith("err:")).join("\n");
  assert.match(error, /update recovery journal is missing\. No recovery record was written/);
  assert.doesNotMatch(error, /Automatic updates are paused/);
}

// A timeout while restoring the previous release must retain the recovery journal and refuse.
if (process.platform === "linux" || process.platform === "darwin") {
  {
    const fixture = updateRuntime({ npm: args => ({ status: 0, stdout: args[0] === "view" ? '"0.13.2"' : "/global/node_modules" }) });
    const npm = fixture.rt.npmAsync;
    let retained: string | undefined;
    fixture.rt.npmAsync = async (args, cache, forward, stop) => {
      if (args[1] !== "cotal-ai@0.13.2") return npm(args, cache, forward, stop);
      retained = cache;
      return { status: null, stdout: "", stderr: "", stopped: true, stopUnconfirmed: true };
    };
    const priorExitCode = process.exitCode;
    process.exitCode = undefined;
    try {
      await update({ values: { self: true }, positionals: [], raw: ["--self"] }, fixture.rt);
      assert.equal(process.exitCode, 1);
      assert.ok(retained && existsSync(join(retained, ".owner")), "unconfirmed archive cache retains its owner record");
      const scratch = dirname(retained);
      assert.match(basename(scratch), /^cotal-update-/);
      assert.deepEqual(readdirSync(scratch), [basename(retained)], "only the unconfirmed archive cache remains in update scratch");
    } finally {
      process.exitCode = priorExitCode;
      if (retained) rmSync(dirname(retained), { recursive: true, force: true });
    }
  }
  for (const unconfirmed of [false, true]) {
    const fixture = updateRuntime({ npm: args => ({ status: 0, stdout: args[0] === "view" ? '"0.13.2"' : "/global/node_modules" }) });
    let retainedCache: string | undefined;
    fixture.rt.npmAsync = async (args, cache, _forward, stop) => {
      if (args[1] === "cotal-ai@0.13.1") {
        retainedCache = cache;
        assert.ok(stop);
        if (!stop.aborted) await new Promise<void>(resolve => stop.addEventListener("abort", () => resolve(), { once: true }));
        return { status: null, stdout: "", stderr: "", stopped: true, ...(unconfirmed ? { stopUnconfirmed: true as const } : {}) };
      }
      return { status: 1, stdout: JSON.stringify({ error: { code: "ENETUNREACH" } }), stderr: "" };
    };
    try {
      assert.equal(await executeUpdate(true, fixture.rt), unconfirmed ? 1 : 0);
      assert.equal(fixture.events.some(event => event.includes("npm process group could not be confirmed stopped")), unconfirmed);
      assert.ok(!fixture.events.some(event => event.startsWith("global:install:")));
    } finally { if (retainedCache) rmSync(retainedCache, { recursive: true, force: true }); }
  }
  for (const unconfirmed of [false, true]) {
    const fixture = updateRuntime({ npm: args => ({ status: 0, stdout: args[0] === "view" ? '"0.13.2"' : "/global/node_modules" }) });
    const npm = fixture.rt.npmAsync;
    let retained: string | undefined;
    fixture.rt.archiveViewLimitMs = 1000;
    fixture.rt.npmAsync = async (args, cache, forward, stop) => {
      if (args[1] !== "cotal-ai@0.13.2") return npm(args, cache, forward, stop);
      retained = cache;
      assert.ok(stop);
      if (!stop.aborted) await new Promise<void>(resolve => stop.addEventListener("abort", () => resolve(), { once: true }));
      return { status: null, stdout: "", stderr: "", stopped: true, ...(unconfirmed ? { stopUnconfirmed: true as const } : {}) };
    };
    try {
      assert.equal(await executeUpdate(true, fixture.rt), 1);
      const sentence = unconfirmed ? "npm process group could not be confirmed stopped" : "npm was still reading metadata for cotal-ai@0.13.2 after 1 seconds, so the release check was stopped";
      assert.ok(fixture.events.some(event => event.includes(`${sentence}. No installed packages were replaced. Run \`cotal update --self\` again.`)));
      assert.ok(!fixture.events.some(event => event.startsWith("global:install:")));
    } finally { if (retained) rmSync(retained, { recursive: true, force: true }); }
  }
  const fixture = updateRuntime({ npm: args => ({ status: 0, stdout: args[0] === "view" ? '"0.13.2"' : "/global/node_modules" }) });
  const npm = fixture.rt.npmAsync;
  let replacing = false;
  let restoreChecks = 0;
  fixture.rt.archiveViewLimitMs = 50;
  fixture.rt.npmAsync = async (args, cache, forward, stop) => {
    if (replacing && args[0] === "view" && args[1] === "cotal-ai@0.13.1") {
      restoreChecks++;
      assert.ok(stop);
      if (!stop.aborted) await new Promise<void>(resolve => stop.addEventListener("abort", () => resolve(), { once: true }));
      return { status: null, stdout: "", stderr: "", stopped: true };
    }
    return npm(args, cache, forward, stop);
  };
  const spawnGlobal = fixture.rt.spawnGlobal;
  fixture.rt.spawnGlobal = async (...args) => {
    if (args[1] === "install") replacing = true;
    if (args[1] === "reconcile") return { status: 1, stdout: "", stderr: "fixture reconciliation failed" };
    return spawnGlobal(...args);
  };
  try {
    assert.equal(await executeUpdate(true, fixture.rt), 1);
    assert.equal(restoreChecks, 1, "rollback checked the previous release and timed out");
    const recovery = readUpdateRecovery();
    assert.equal(recovery?.phase, "paused");
    assert.match(recovery?.reason ?? "", /release check was stopped/);
    assert.equal(fixture.events.filter(event => event.startsWith("global:install:")).length, 1);
    fixture.rt.recoveryOwnerStart = () => undefined;
    await assert.rejects(recoverInterruptedUpdate(fixture.rt), /release check was stopped/);
    assert.equal(restoreChecks, 2, "interrupted recovery checked the previous release and timed out");
    assert.equal(readUpdateRecovery()?.phase, "paused");
    assert.equal(fixture.events.filter(event => event.startsWith("global:install:")).length, 1);
  } finally {
    const recovery = readUpdateRecovery();
    if (recovery?.snapshot) rmSync(recovery.snapshot, { recursive: true, force: true });
    clearUpdateRecovery();
  }
}

// --- archive metadata overlaps only independent reads and preserves deterministic failure order ---
{
  const fixture = updateRuntime({ npm: args => ({ status: 0, stdout: args[0] === "view" ? '"0.13.2"' : "/global/node_modules" }) });
  let active = 0, maximum = 0, completed = 0;
  const caches = new Set<string>();
  fixture.rt.npmAsync = async args => {
    const cache = args[args.indexOf("--cache") + 1]!;
    caches.add(cache);
    active++; maximum = Math.max(maximum, active);
    try {
      const name = args[1]!.replace(/@0\.13\.2$/, "");
      await new Promise(resolve => setTimeout(resolve, name.endsWith("first") ? 20 : 1));
      assert.ok(existsSync(cache), "cache remains until every concurrent read ends");
      completed++;
      if (name !== "cotal-ai") return { status: 1, stdout: "", stderr: `unavailable ${name}` };
      return { status: 0, stdout: JSON.stringify({ name, version: "0.13.2", dist: { tarball: "https://registry.example/root.tgz", integrity: "sha512-fixture" },
        dependencies: { "@cotal-ai/first": "0.13.2", "@cotal-ai/second": "0.13.2", "@cotal-ai/third": "0.13.2" } }), stderr: "" };
    } finally { active--; }
  };
  assert.equal(await executeUpdate(true, fixture.rt), 1);
  // The target reads its root, then its three dependencies at once. The check of the release being left starts first and reads only its
  // root, which this fake registry refuses, so that check ends after one request. That read has the same 1 ms delay as the target's
  // root read and starts before it, so it has ended when the target's dependency reads begin, and the widest moment is the target's
  // three. The update's own limit is four npm processes counting both checks.
  assert.equal(maximum, 3, `metadata process concurrency: the most reads in flight at once was ${maximum}, expected the target's three dependencies`);
  assert.equal(completed, 5, `every started request settles before the update returns: ${completed} settled, expected 5, the target's root and three dependency reads and the release being left's root read`);
  assert.ok(fixture.events.some(event => event.includes("metadata for @cotal-ai/first@0.13.2 is unavailable")), "first discovery-order failure wins, not fastest failure");
  assert.ok([...caches].every(cache => !existsSync(cache)));
  assert.ok(!fixture.events.some(event => event.startsWith("global:")));
}

// --- only the selected latest's structured npm ETARGET is a release deferral -------------------
for (const [code, summary, deferred] of [
  ["ETARGET", "No matching version found for cotal-ai@0.13.2.", true],
  ["ETARGET", "No matching version found for cotal-ai@0.13.1.", false],
  ["ETARGET", "No matching version found for @cotal-ai/core@0.13.2.", false],
  ["ETARGET", "No matching version found for cotal-ai@^0.13.2.", false],
  ["EACCES", "No matching version found for cotal-ai@0.13.2.", false],
  ["ETARGET", "No matching version found for cotal-ai@0.13.20.", false],
] as const) {
  const fixture = updateRuntime({
    npm: args => ({ status: 0, stdout: args[0] === "view" ? '"0.13.2"' : "/global/node_modules" }),
    spawn: () => ({ status: 1 }),
  });
  let installs = 0;
  fixture.rt.spawnGlobal = async (_root, operation, _file, args, _env, inherit) => {
    fixture.events.push(`global:${operation}`);
    if (operation === "reconcile") return { status: args[0].includes("/cotal-ai/") && !fixture.events.includes("rollback-install") ? 1 : 0, stdout: "", stderr: "" };
    if (installs++ > 0) { fixture.events.push("rollback-install"); return { status: 0, stdout: "", stderr: "" }; }
    assert.ok(args.includes("--json"));
    assert.equal(inherit, false, "npm's structured result must be captured");
    return { status: 1, stdout: JSON.stringify({ error: { code, summary } }), stderr: "" };
  };
  assert.equal(await executeUpdate(true, fixture.rt), deferred ? 0 : 1, `${code}: ${summary}`);
  assert.equal(
    fixture.events.includes("out:cotal-ai@0.13.2 is not available yet. The release is still arriving; the next update check will try it again. No packages were replaced."),
    deferred,
  );
  assert.equal(fixture.events.some(event => event.includes("release is still arriving")), deferred);
  assert.equal(fixture.events.some(event => event === "global:reconcile"), !deferred, "only a real install failure enters repair");
}

// A waiting updater rechecks the selected release, releases its reservation before re-entry,
// preserves the user's selection and consent, and never rolls back another updater's result.
for (const installed of ["0.13.2", "0.13.3"]) {
  const fixture = updateRuntime({ npm: args => ({ status: 0, stdout: args[0] === "view" ? '"0.13.2"' : "/global/node_modules" }) });
  fixture.rt.globalVersion = () => installed;
  fixture.rt.spawn = (_file, args) => {
    assert.ok(fixture.events.includes("release-global:/global/node_modules"));
    assert.deepEqual(args, ["/global/node_modules/cotal-ai/dist/cotal.js", "update", "--self", "--space", "chosen", "--server", "nats://example:4222", "--creds", "/tmp/selected.creds", "--on", "chosen-manager", "--stop-agents"]);
    return { status: 7, stdout: "", stderr: "recheck refused" };
  };
  assert.equal(await executeUpdate(true, fixture.rt, { space: "chosen", server: "nats://example:4222", creds: "/tmp/selected.creds", on: "chosen-manager", "stop-agents": true }), 7);
  assert.ok(fixture.events.includes(`verify:/global/node_modules:${installed}`));
  assert.ok(!fixture.events.some(event => event.startsWith("global:install:") || event === "reconcile"));
}

// --- --self: exact checked artifact, alternate global root, verified child, status propagation ----
{
  const successful = updateRuntime({
    npm: (args) => {
      if (args[0] === "view") return { status: 0, stdout: '"0.13.2"' };
      if (args[0] === "root") return { status: 0, stdout: "/alternate/global/node_modules\n" };
      return { status: 0 };
    },
  });
  let rollbackSnapshot: string | undefined;
  successful.rt.waitForInstalledGeneration = async () => {
    rollbackSnapshot = readUpdateRecovery()?.snapshot;
    assert.ok(rollbackSnapshot && existsSync(rollbackSnapshot), "rollback is available while checking activation");
  };
  successful.rt.collectCompletedConnectorSets = async version => {
    assert.equal(version, "0.13.2");
    assert.equal(readUpdateRecovery(), undefined, "cleanup follows recovery journal retirement");
    assert.ok(rollbackSnapshot && !existsSync(rollbackSnapshot), "cleanup follows snapshot deletion");
    successful.events.push("collect-connector-sets");
  };
  assert.equal(await executeUpdate(true, successful.rt), 0);
  assert.ok(successful.events.includes("collect-connector-sets"));
  assert.ok(successful.events.some((event) => event.includes("global:install:/alternate/global/node_modules:") && event.includes("install -g cotal-ai@0.13.2")));
  assert.ok(successful.events.includes("claim-global:/alternate/global/node_modules"));
  const installEvent = successful.events.findIndex((event) => event.startsWith("global:install:"));
  const reconcileEvent = successful.events.findIndex((event) => event.startsWith("global:reconcile:"));
  assert.ok(successful.events.indexOf("claim-global:/alternate/global/node_modules") < installEvent);
  assert.ok(reconcileEvent < successful.events.indexOf("release-global:/alternate/global/node_modules"));
  assert.ok(successful.events.includes("verify:/alternate/global/node_modules:0.13.2"));
  assert.ok(successful.events.some((event) => event.includes("global:reconcile:/alternate/global/node_modules:/node /alternate/global/node_modules/cotal-ai/dist/cotal.js update")));
  assert.ok(successful.events.some((event) => event.includes("npm's global installation") && event.includes("process remains loaded")));
  assert.ok(!successful.events.includes("reconcile"), "old generation is not reconciled before self-upgrade");
  const selfReport = successful.events.indexOf("report-running-manager");
  assert.ok(selfReport !== -1 && selfReport < installEvent, "self-update reports the running manager before the global install");

  const namedTarget = updateRuntime({
    npm: (args) => {
      if (args[0] === "view") return { status: 0, stdout: '"0.13.2"' };
      if (args[0] === "root") return { status: 0, stdout: "/alternate/global/node_modules\n" };
      return { status: 0 };
    },
  });
  assert.equal(await executeUpdate(true, namedTarget.rt, {
    space: "named-space",
    server: "nats://example:4222",
    creds: "/tmp/creds.creds",
  }), 0);
  assert.ok(
    namedTarget.events.some((event) => event.includes("global:reconcile:/alternate/global/node_modules:/node /alternate/global/node_modules/cotal-ai/dist/cotal.js update --space named-space --server nats://example:4222 --creds /tmp/creds.creds")),
    "self-update replacement child carries the selected target flags",
  );

  // #3239: an owner with several live managers names this machine's with `--on`; the reconcile the
  // new binary runs reads the same manager, or it refuses the selection the parent just passed.
  const pinnedTarget = updateRuntime({
    npm: (args) => {
      if (args[0] === "view") return { status: 0, stdout: '"0.13.2"' };
      if (args[0] === "root") return { status: 0, stdout: "/alternate/global/node_modules\n" };
      return { status: 0 };
    },
  });
  assert.equal(await executeUpdate(true, pinnedTarget.rt, { space: "named-space", on: "66m64nqra6qn8q6xlakgpiwelikogaw" }), 0);
  assert.ok(
    pinnedTarget.events.some((event) => event.includes("global:reconcile:/alternate/global/node_modules:/node /alternate/global/node_modules/cotal-ai/dist/cotal.js update --space named-space --on 66m64nqra6qn8q6xlakgpiwelikogaw")),
    "self-update replacement child carries the manager pin with the target flags",
  );

  const selfLegacy = updateRuntime({
    reportRunningManager: async () => "legacy",
    npm: (args) => {
      if (args[0] === "view") return { status: 0, stdout: '"0.13.2"' };
      if (args[0] === "root") return { status: 0, stdout: "/alternate/global/node_modules\n" };
      return { status: 0 };
    },
  });
  assert.equal(await executeUpdate(true, selfLegacy.rt, { space: "named-space" }), 1);
  assert.ok(selfLegacy.events.includes("report-running-manager"), "self-update classifies the selected manager before install");
  assert.ok(!selfLegacy.events.some((event) => event.startsWith("global:install")), "legacy report refuses the global install");

  const failedChild = updateRuntime({
    npm: (args) => args[0] === "view"
      ? { status: 0, stdout: '"0.13.2"' }
      : args[0] === "root"
        ? { status: 0, stdout: "/global/node_modules" }
        : { status: 0 },
    spawn: (_file, _args, env) => env.COTAL_UPDATE_TARGET_VERSION === "0.13.1" ? { status: 0 } : { status: 7, stderr: "child failed" },
  });
  assert.equal(await executeUpdate(true, failedChild.rt), 7);
  const priorExitCode = process.exitCode;
  process.exitCode = undefined;
  try {
    await update({ values: { self: true }, positionals: [], raw: ["--self"] }, failedChild.rt);
    assert.equal(process.exitCode, 7, "the global child status reaches the top-level process exit code");
  } finally {
    process.exitCode = priorExitCode;
  }
}

// --- interrupts retain update custody until verification and reconciliation finish --------------
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  const beforeInt = process.listenerCount("SIGINT");
  const beforeTerm = process.listenerCount("SIGTERM");
  const beforeHup = process.listenerCount("SIGHUP");
  const { rt, events } = updateRuntime({
    npm: (args) => ({ status: 0, stdout: args[0] === "view" ? '"0.13.2"' : "/global/node_modules" }),
  });
  let discarded = 0, published = 0, preflighted = 0;
  rt.prepareExecution = async () => {
    assert.equal(process.listenerCount("SIGINT"), beforeInt, "SIGINT is not caught during staging");
    assert.equal(process.listenerCount("SIGTERM"), beforeTerm, "SIGTERM is not caught during staging");
    assert.equal(process.listenerCount("SIGHUP"), beforeHup + 1, "SIGHUP is caught during staging");
    if (signal === "SIGHUP") {
      process.emit("SIGHUP", "SIGHUP");
    } else {
      const child = spawnSync(
        process.execPath,
        ["-e", `process.kill(process.pid, ${JSON.stringify(signal)}); setInterval(() => {}, 1000);`],
        { encoding: "utf8", timeout: 10_000 },
      );
      assert.equal(child.status, null, `uncaught ${signal} terminates staging as on main`);
      assert.equal(child.signal, signal);
      throw new Error(`staging cancelled by ${signal}`);
    }
    return {
      entry: "/global/node_modules/cotal-ai/dist/cotal.js",
      journal: "/private/execution.json",
      async preflight() { preflighted++; },
      publish() { published++; },
      restore() {},
      verify() {},
      discard() { discarded++; },
    };
  };
  let thrown: unknown;
  let status: number | undefined;
  try {
    status = await executeUpdate(true, rt);
  } catch (error) {
    thrown = error;
  }
  await new Promise<void>((resolve) => setImmediate(resolve));
  if (signal === "SIGHUP") {
    assert.equal(thrown, undefined);
    assert.equal(status, 129, "SIGHUP during staging exits 129");
    assert.equal(discarded, 1, "SIGHUP during staging discards the unpublished generation");
  } else {
    assert.equal(status, 1, `${signal} staging termination refuses without publishing`);
    assert.equal(thrown, undefined);
  }
  assert.equal(preflighted, 0, `${signal} during staging does not run target preflight`);
  assert.equal(published, 0, `${signal} during staging does not publish or replace packages`);
  assert.ok(!events.some((event) => /^(global:|reconcile|verify:)/.test(event)), `${signal} during staging starts no global install or reconcile`);
  assert.equal(events.filter((event) => event.includes("Interrupt received;")).length, 0, `${signal} during staging prints no post-replacement interrupt notice`);
  assert.equal(readUpdateRecovery(), undefined, `${signal} during staging writes no recovery journal`);
  assert.equal(events.at(-1), "release-global:/global/node_modules");
  assert.equal(process.listenerCount("SIGINT"), beforeInt);
  assert.equal(process.listenerCount("SIGTERM"), beforeTerm);
  assert.equal(process.listenerCount("SIGHUP"), beforeHup);
}
{
  const root = mkdtempSync(join(tmpdir(), "cotal-staging-sig-"));
  const installed = join(root, "prefix/lib/node_modules/cotal-ai");
  mkdirSync(join(installed, "dist"), { recursive: true, mode: 0o700 });
  writeFileSync(join(installed, "package.json"), JSON.stringify({ name: "cotal-ai", version: "0.13.1" }));
  const entry = join(installed, "dist/cotal.js");
  writeFileSync(entry, "#!/usr/bin/env node\n", { mode: 0o755 });
  try {
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      const marker = join(root, `replaced-${signal}`);
      const script = `
        import { writeFileSync } from "node:fs";
        import { executeUpdate, updateRuntime } from ${JSON.stringify(new URL("../src/commands/update.js", import.meta.url).href)};
        const rt = Object.assign({}, updateRuntime, {
          version: () => "0.13.1",
          npm: (args) => ({ status: 0, stdout: args[0] === "view" ? '"0.13.2"' : ${JSON.stringify(join(root, "prefix/lib/node_modules"))}, stderr: "" }),
          releaseNpm: () => ({ status: 0, stdout: JSON.stringify({ name: "cotal-ai", version: "0.13.2", dist: { tarball: "https://registry.example/pkg.tgz", integrity: "sha512-fx" } }), stderr: "" }),
          npmAsync: async () => ({ status: 0, stdout: JSON.stringify({ name: "cotal-ai", version: "0.13.2", dist: { tarball: "https://registry.example/pkg.tgz", integrity: "sha512-fx" } }), stderr: "" }),
          installPrefix: () => ${JSON.stringify(join(root, "prefix"))},
          executionGlobalRoot: () => ${JSON.stringify(join(root, "prefix/lib/node_modules"))},
          claimGlobalUpdate: () => () => {},
          extensions: () => [],
          prepareExecution: async () => {
            process.kill(process.pid, ${JSON.stringify(signal)});
            await new Promise((resolve) => setTimeout(resolve, 10000));
            writeFileSync(${JSON.stringify(marker)}, "replaced");
            throw new Error("unreachable");
          },
        });
        await executeUpdate(true, rt);
      `;
      const child = spawnSync(
        process.execPath,
        [...process.execArgv, "--input-type=module", "-e", script],
        {
          encoding: "utf8",
          timeout: 20_000,
          env: {
            ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("COTAL_"))),
            HOME: root,
            COTAL_HOME: join(root, "cotal"),
            XDG_CONFIG_HOME: join(root, "config"),
            TMPDIR: root,
            COTAL_SKIP_CONNECTOR_SEED: "1",
            DO_NOT_TRACK: "1",
          },
        },
      );
      assert.equal(child.status, null, `real ${signal} during staging terminates child instead of continuing:\n${child.stdout}\n${child.stderr}`);
      assert.equal(child.signal, signal, `real ${signal} during staging exits with signal ${signal} as on main`);
      assert.doesNotMatch(child.stdout + child.stderr, /Interrupt received;/);
      assert.equal(existsSync(marker), false, `real ${signal} during staging replaces nothing`);
      assert.equal(JSON.parse(readFileSync(join(installed, "package.json"), "utf8")).version, "0.13.1");
      assert.equal(existsSync(join(root, "cotal/update-recovery.json")), false);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]] as const) {
  for (const phase of ["install", "reconcile"] as const) {
    const beforeInt = process.listenerCount("SIGINT");
    const beforeTerm = process.listenerCount("SIGTERM");
    const beforeHup = process.listenerCount("SIGHUP");
    const { rt, events } = updateRuntime({
      npm: (args) => ({ status: 0, stdout: args[0] === "view" ? '"0.13.2"' : "/global/node_modules" }),
    });
    const spawnGlobal = rt.spawnGlobal;
    rt.spawnGlobal = async (...args) => {
      if (args[1] === phase) {
        process.emit(signal, signal);
        process.emit(signal, signal);
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.ok(!events.includes("release-global:/global/node_modules"), "interrupt keeps the global mutation lock until the child settles");
      }
      return spawnGlobal(...args);
    };
    assert.equal(await executeUpdate(true, rt), code);
    if (signal === "SIGHUP") {
      if (phase === "install") {
        assert.ok(!events.includes("verify:/global/node_modules:0.13.2"), "hangup during install does not start verification");
        assert.ok(!events.some((event) => event.startsWith("global:reconcile:")), "hangup during install does not start reconciliation");
      } else {
        assert.equal(events.filter((event) => event.startsWith("global:reconcile:")).length, 1, "hangup during reconciliation starts no retry child");
      }
      assert.equal(events.filter((event) => event.includes("Interrupt received;")).length, 0);
      const recovery = readUpdateRecovery();
      assert.equal(recovery?.phase, "replacing", "hangup leaves the recovery journal for the next run");
      if (recovery?.snapshot) rmSync(recovery.snapshot, { recursive: true, force: true });
      clearUpdateRecovery();
    } else {
      assert.ok(events.includes("verify:/global/node_modules:0.13.2"), "interruption still verifies the installed package");
      assert.ok(events.some((event) => event.startsWith("global:reconcile:")), "interruption still reconciles matching extensions");
      assert.equal(events.filter((event) => event.includes("Interrupt received;")).length, 1, "repeated interrupts produce one explanation");
    }
    assert.equal(events.at(-1), "release-global:/global/node_modules");
    assert.equal(process.listenerCount("SIGINT"), beforeInt, "SIGINT handling is restored after the update");
    assert.equal(process.listenerCount("SIGTERM"), beforeTerm, "SIGTERM handling is restored after the update");
    assert.equal(process.listenerCount("SIGHUP"), beforeHup, "SIGHUP handling is restored after the update");
  }
}

// --- the registry version read leaves nothing in npm's own cache, logs or notifier stamp ---------
{
  let cache: string | undefined;
  const { rt, events } = updateRuntime({
    npm: (args) => {
      if (args[0] !== "view") return { status: 0 };
      const at = args.indexOf("--cache");
      cache = at > 0 ? args[at + 1] : undefined;
      assert.ok(cache !== undefined && existsSync(cache), "the read runs against a throwaway cache that exists while npm runs");
      return { status: 0, stdout: '"0.13.2"' };
    },
  });
  let out = "";
  const realWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((s: string) => ((out += s), true)) as typeof process.stdout.write;
  try {
    await update({ values: { check: true, json: true }, positionals: [], raw: ["--check", "--json"] }, rt);
  } finally {
    process.stdout.write = realWrite;
  }
  const view = events.find((event) => event.startsWith("npm:view"));
  assert.ok(view?.includes(" --logs-max=0") && view.includes(" --update-notifier=false"), `the read writes no npm log and runs no npm update notifier: ${view}`);
  assert.ok(cache !== undefined && cache.startsWith(tmpdir()) && !existsSync(cache), `the throwaway cache is under the temp directory and removed afterwards: ${cache}`);
  assert.equal(JSON.parse(out).result.latest, "0.13.2", "the check still reports the registry version");
}

// --- a target settled on local proof only completes nothing destructive ---------------------------
// The target's retained Managers settled only on local proof: the release is installed, but the
// transaction's recovery state stays (snapshot and journal on disk), no "reconciled" line is printed
// and no completed-set collection runs. Asserted on effects, not on which predicate ran.
{
  const local = updateRuntime({
    npm: (args) => args[0] === "view" ? { status: 0, stdout: '"0.13.2"' } : args[0] === "root" ? { status: 0, stdout: "/global/node_modules\n" } : { status: 0 },
  });
  let snapshotPath: string | undefined;
  local.rt.waitForInstalledGeneration = async () => {
    snapshotPath = readUpdateRecovery()?.snapshot;
    return { retainedLocal: "Cotal 0.13.2 is installed and its service is running. Manager m1 is running locally. Its mesh status could not be verified." };
  };
  local.rt.collectCompletedConnectorSets = async () => void local.events.push("collect-connector-sets");
  const code = await executeUpdate(true, local.rt);
  const journal = readUpdateRecovery();
  const evidence = { code, journal: journal ?? null, snapshot: snapshotPath ?? null, lines: local.events.filter(event => event.startsWith("out:") || event.startsWith("err:")).slice(-8) };
  assert.ok(snapshotPath && existsSync(snapshotPath), `the rollback snapshot is kept: ${JSON.stringify(evidence)}`);
  assert.ok(journal?.target === "0.13.2" && journal.phase === "verified-ready", `the transaction's journal is kept: ${JSON.stringify(evidence)}`);
  assert.ok(!local.events.some(event => /reconciled/.test(event)), `no "reconciled" line: ${JSON.stringify(evidence)}`);
  assert.ok(!local.events.includes("collect-connector-sets"), `no completed-set collection: ${JSON.stringify(evidence)}`);
  assert.equal(code, 0, `the update completes (installed, service running): ${JSON.stringify(evidence)}`);
  if (snapshotPath) rmSync(snapshotPath, { recursive: true, force: true });
  clearUpdateRecovery();
}

/** Write the recovery record as another process would: straight to the file under the test home. */
function writeForeignRecovery(record: Record<string, unknown>): void {
  const home = process.env.COTAL_HOME;
  assert.ok(home, "update-isolation sets the test home");
  writeFileSync(join(home, "update-recovery.json"), `${JSON.stringify({ ...record, v: 1, recordedAt: new Date().toISOString() }, null, 2)}\n`, { mode: 0o600 });
}

// --- a reconcile child that recorded the paused retained decision leaves it for the finisher ---------
// The child is another process of the same transaction: it writes the paused record with the retained decision
// and exits 0. The parent keeps that record and its snapshot, does not rewrite it as verified, prints no
// "reconciled" line, collects no sets, and exits 0 (the release is installed and its service runs).
{
  const settled = updateRuntime({
    npm: (args) => args[0] === "view" ? { status: 0, stdout: '"0.13.2"' } : args[0] === "root" ? { status: 0, stdout: "/global/node_modules\n" } : { status: 0 },
    spawn: (_file, args) => {
      const record = readUpdateRecovery();
      if (args.includes("update") && record?.phase === "replacing" && record.owner) {
        writeForeignRecovery({ ...record, installed: "0.13.2", phase: "paused", reason: "the retained Managers settled on local proof only",
          retainedPending: { id: "e".repeat(32), transaction: record.owner.nonce, installation: "/global/node_modules/cotal-ai", target: "0.13.2", cut: {}, pin: {}, line: "Cotal 0.13.2 is installed and its service is running." } });
      }
      return { status: 0 };
    },
  });
  let waited = false;
  settled.rt.waitForInstalledGeneration = async () => { waited = true; };
  settled.rt.collectCompletedConnectorSets = async () => void settled.events.push("collect-connector-sets");
  const code = await executeUpdate(true, settled.rt);
  const after = readUpdateRecovery();
  const evidence = { code, waited, after: after ?? null, lines: settled.events.filter(event => event.startsWith("out:") || event.startsWith("err:")).slice(-8) };
  assert.ok(after?.phase === "paused" && after.retainedPending?.target === "0.13.2", `the paused retained decision is kept as written: ${JSON.stringify(evidence)}`);
  assert.ok(after?.snapshot && existsSync(after.snapshot), `its snapshot is kept: ${JSON.stringify(evidence)}`);
  assert.ok(!settled.events.some(event => /reconciled|record changed/.test(event)) && !settled.events.includes("collect-connector-sets"), `nothing is reported as reconciled or foreign: ${JSON.stringify(evidence)}`);
  assert.equal(code, 0, `the update completes (installed, service running): ${JSON.stringify(evidence)}`);
  if (after?.snapshot) rmSync(after.snapshot, { recursive: true, force: true });
  clearUpdateRecovery();
}

// --- the finisher: a paused record that carries the retained decision is finished, never rolled back ----
// The transaction that wrote it has exited (its owner reads as gone). The next update and the next service
// start run the installed target: each rechecks the retained Managers with the record still paused. An answer
// clears the record and removes the snapshot without installing anything; a recheck that is still local only
// leaves both as they are. A decision for another installation is left alone, and is not rolled back either.
{
  const pendingLine = "Cotal 0.13.2 is installed and its service is running. Manager m1 is running locally. Its mesh status could not be verified.";
  const leavePaused = (installation = "/global/node_modules/cotal-ai") => {
    mkdirSync(globalConfigDir(), { recursive: true, mode: 0o700 });
    const snapshot = mkdtempSync(join(globalConfigDir(), ".update-snapshot-"));
    const owner = { pid: 4646, start: "gone-start", nonce: "gone-nonce" };
    writeForeignRecovery({ previous: "0.13.1", target: "0.13.2", installed: "0.13.2", phase: "paused", reason: "the retained Managers settled on local proof only", owner, snapshot,
      retainedPending: { id: "f".repeat(32), transaction: owner.nonce, installation, target: "0.13.2", cut: {}, pin: {}, line: pendingLine } });
    return { snapshot, record: readUpdateRecovery()! };
  };
  const finisher = (answer: "answered" | "local") => {
    const fixture = updateRuntime({ version: "0.13.2", npm: (args) => args[0] === "root" ? { status: 0, stdout: "/global/node_modules\n" } : { status: 0, stdout: '"0.13.2"' } });
    fixture.rt.recoveryOwnerStart = () => undefined;
    const seen: Array<string | undefined> = [];
    fixture.rt.waitForInstalledGeneration = async () => {
      seen.push(readUpdateRecovery()?.phase);
      return answer === "answered" ? undefined : { retainedLocal: pendingLine };
    };
    return { ...fixture, seen };
  };
  const run = async (fixture: ReturnType<typeof finisher>, startup: boolean) => {
    try { await recoverInterruptedUpdate(fixture.rt, startup); return undefined; }
    catch (error) { return (error as Error).message; }
  };
  for (const startup of [false, true]) {
    const where = startup ? "the next service start" : "the next update";
    const { snapshot } = leavePaused();
    const answered = finisher("answered");
    const error = await run(answered, startup);
    const evidence = { where, error: error ?? null, after: readUpdateRecovery() ?? null, seen: answered.seen, events: answered.events.filter(event => /global:|out:|err:/.test(event)).slice(-8) };
    assert.ok(!answered.events.some(event => event.startsWith("global:install:")), `${where} installs nothing over the retained decision: ${JSON.stringify(evidence)}`);
    assert.ok(answered.seen.length > 0 && answered.seen.every(phase => phase === "paused"), `${where} rechecks with the record still paused: ${JSON.stringify(evidence)}`);
    assert.ok(error === undefined && readUpdateRecovery() === undefined && !existsSync(snapshot), `${where} finishes: no record, no snapshot: ${JSON.stringify(evidence)}`);
    rmSync(snapshot, { recursive: true, force: true });
    clearUpdateRecovery();
  }
  {
    const { snapshot, record } = leavePaused();
    const local = finisher("local");
    const error = await run(local, false);
    const evidence = { error: error ?? null, after: readUpdateRecovery() ?? null, seen: local.seen };
    assert.ok(!local.events.some(event => event.startsWith("global:install:")), `a recheck still local only rolls nothing back: ${JSON.stringify(evidence)}`);
    assert.ok(error === undefined && JSON.stringify(readUpdateRecovery()) === JSON.stringify(record) && existsSync(snapshot), `the paused record and its snapshot stay as they are: ${JSON.stringify(evidence)}`);
    rmSync(snapshot, { recursive: true, force: true });
    clearUpdateRecovery();
  }
  // A second update over a standing decision whose Managers still do not answer: no new transaction starts, the
  // standing record and its snapshot are kept as they are, and nothing tells the person to restore or rerun.
  for (const [label, values, raw] of [["update --self", { self: true }, ["--self"]], ["plain update", {}, []]] as const) {
    const { snapshot, record } = leavePaused();
    const second = finisher("local");
    // The newer release is served with usable metadata, as the registry serves it; only the version reply names 0.13.3.
    const served = second.rt.npm;
    second.rt.npm = (args, inherit) => args[0] === "view" && args[2] !== "--json" ? { status: 0, stdout: '"0.13.3"', stderr: "" } : served(args, inherit);
    process.exitCode = undefined;
    let threw: string | undefined;
    try { await update({ values, positionals: [], raw: [...raw] }, second.rt); } catch (error) { threw = (error as Error).message; }
    const lines = second.events.filter(event => event.startsWith("out:") || event.startsWith("err:"));
    const evidence = { label, threw: threw ?? null, exitCode: process.exitCode ?? 0, lines: lines.slice(-8), after: readUpdateRecovery() ?? null };
    assert.ok(JSON.stringify(readUpdateRecovery()) === JSON.stringify(record) && existsSync(snapshot), `${label} keeps the standing record and its snapshot as they are: ${JSON.stringify(evidence)}`);
    assert.ok(!second.events.some(event => event.startsWith("global:install:") || event === "reconcile"), `${label} starts no new transaction and writes no connector: ${JSON.stringify(evidence)}`);
    assert.ok(threw === undefined && (process.exitCode ?? 0) === 0, `${label} ends successfully: ${JSON.stringify(evidence)}`);
    assert.ok(![threw ?? "", ...lines].some(line => /restor|run `?cotal update|cannot update/i.test(line)), `${label} tells no one to restore or rerun: ${JSON.stringify(evidence)}`);
    process.exitCode = undefined;
    rmSync(snapshot, { recursive: true, force: true });
    clearUpdateRecovery();
  }
  {
    const { snapshot, record } = leavePaused("/another/prefix/lib/node_modules/cotal-ai");
    const other = finisher("answered");
    const error = await run(other, false);
    const evidence = { error: error ?? null, after: readUpdateRecovery() ?? null, seen: other.seen };
    assert.ok(!other.events.some(event => event.startsWith("global:install:")) && other.seen.length === 0, `another installation's decision is neither finished nor rolled back: ${JSON.stringify(evidence)}`);
    assert.ok(JSON.stringify(readUpdateRecovery()) === JSON.stringify(record) && existsSync(snapshot), `it is left as it is: ${JSON.stringify(evidence)}`);
    rmSync(snapshot, { recursive: true, force: true });
    clearUpdateRecovery();
  }
  // The finisher has no public surface: the update command's flags are the ones it had.
  assert.deepEqual(updateFlags.map(flag => flag.name), ["auto", "notify", "self", "stop-agents", "check", "json", "plain", "space", "server", "creds", "on"], "no flag was added for the finisher");
}

// --- the finisher's closure section: compare and clear only; the recheck and the reclaim are outside -----
// A released service that starts while the closure is held waits for it (0.192.0: command.ts:716 ->
// update.ts:439 -> update-closure.ts:137) and systemd ends a start after 60 s. So the probe that rechecks the
// Managers, every seat, connector and npm effect, and the snapshot's removal run with the closure released;
// under it the finisher only compares the exact transaction, the selected generation and the durable completion
// evidence, refuses on a mismatch, and clears the record. Asserted on what runs under the hold, not elapsed time.
{
  const pendingLine = "Cotal 0.13.2 is installed and its service is running. Manager m1 is running locally. Its mesh status could not be verified.";
  const leave = () => {
    mkdirSync(globalConfigDir(), { recursive: true, mode: 0o700 });
    const snapshot = mkdtempSync(join(globalConfigDir(), ".update-snapshot-"));
    const owner = { pid: 4949, start: "gone-start", nonce: "gone-nonce" };
    writeForeignRecovery({ previous: "0.13.1", target: "0.13.2", installed: "0.13.2", phase: "paused", reason: "the retained Managers settled on local proof only", owner, snapshot,
      retainedPending: { id: "9".repeat(32), transaction: owner.nonce, installation: "/global/node_modules/cotal-ai", target: "0.13.2", cut: {}, pin: {}, line: pendingLine } });
    return { snapshot, record: readUpdateRecovery()! };
  };
  const watched = ["reconcile", "refreshConnectors", "refreshClients", "prepareReconciliation", "collectCompletedConnectorSets", "finishDeferredActivation",
    "reportRunningManager", "prepareReplacement", "claimUpdatePass", "claimGlobalUpdate", "npm", "npmAsync", "spawn", "spawnGlobal", "waitForInstalledGeneration"] as const;
  const finisher = (recheck: () => Promise<undefined | { retainedLocal: string }>) => {
    const fixture = updateRuntime({ version: "0.13.2", npm: (args) => args[0] === "root" ? { status: 0, stdout: "/global/node_modules\n" } : { status: 0, stdout: '"0.13.2"' } });
    fixture.rt.recoveryOwnerStart = () => undefined;
    fixture.rt.waitForInstalledGeneration = recheck;
    const underHold: string[] = [];
    const ran: string[] = [];
    for (const name of watched) {
      const real = fixture.rt[name] as unknown as ((...args: unknown[]) => unknown) | undefined;
      (fixture.rt as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => {
        ran.push(name);
        if (heldUpdateClosureNonce() !== undefined) underHold.push(name);
        return real?.(...args);
      };
    }
    return { ...fixture, underHold, ran };
  };
  const run = async (fixture: { rt: UpdateRuntime }) => {
    try { await recoverInterruptedUpdate(fixture.rt, false); return undefined; } catch (e) { return (e as Error).message; }
  };
  {
    const { snapshot } = leave();
    const answered = finisher(async () => undefined);
    const error = await run(answered);
    const evidence = { error: error ?? null, underHold: answered.underHold, ran: answered.ran, after: readUpdateRecovery() ?? null, snapshot: existsSync(snapshot) };
    assert.ok(error === undefined && readUpdateRecovery() === undefined && !existsSync(snapshot), `the finisher finished: ${JSON.stringify(evidence)}`);
    assert.ok(answered.ran.includes("waitForInstalledGeneration"), `the Managers were rechecked: ${JSON.stringify(evidence)}`);
    assert.deepEqual(answered.underHold, [], `the recheck and every seat, connector and npm effect run outside the closure: ${JSON.stringify(evidence)}`);
    assert.equal(heldUpdateClosureNonce(), undefined, `the closure is released: ${JSON.stringify(evidence)}`);
    rmSync(snapshot, { recursive: true, force: true });
    clearUpdateRecovery();
  }
  {
    // The record changes between the recheck and the section: the section refuses and keeps both.
    const { snapshot } = leave();
    const changed = finisher(async () => {
      const current = readUpdateRecovery()!;
      writeForeignRecovery({ ...current, reason: "another finisher wrote this", owner: { pid: 5050, start: "other", nonce: "other-nonce" } });
      return undefined;
    });
    const error = await run(changed);
    const after = readUpdateRecovery();
    const evidence = { error: error ?? null, after: after ?? null, snapshot: existsSync(snapshot), underHold: changed.underHold };
    assert.ok(after?.reason === "another finisher wrote this" && existsSync(snapshot), `a record changed after the recheck is refused, and the record and snapshot are kept: ${JSON.stringify(evidence)}`);
    assert.ok(!changed.events.some(event => event.startsWith("global:install:")), `nothing is rolled back: ${JSON.stringify(evidence)}`);
    assert.equal(heldUpdateClosureNonce(), undefined, `the closure is released after a refusal: ${JSON.stringify(evidence)}`);
    rmSync(snapshot, { recursive: true, force: true });
    clearUpdateRecovery();
  }
  {
    // A recheck that fails or never answers is bounded outside the section: the closure is not held across it,
    // and the record and snapshot stay as they are.
    for (const [label, recheck] of [
      ["fails", async () => { throw new Error("the status read failed"); }],
      ["times out", async () => { throw new Error("no convergence progress for 120s"); }],
    ] as const) {
      const { snapshot, record } = leave();
      let heldDuringRecheck: boolean | undefined;
      const failing = finisher(async () => { heldDuringRecheck = heldUpdateClosureNonce() !== undefined; return recheck(); });
      const error = await run(failing);
      const evidence = { label, error: error ?? null, heldDuringRecheck, after: readUpdateRecovery() ?? null };
      assert.equal(heldDuringRecheck, false, `a recheck that ${label} runs without the closure: ${JSON.stringify(evidence)}`);
      assert.ok(JSON.stringify(readUpdateRecovery()) === JSON.stringify(record) && existsSync(snapshot), `a recheck that ${label} leaves the record and snapshot as they are: ${JSON.stringify(evidence)}`);
      assert.equal(heldUpdateClosureNonce(), undefined, `the closure is released after a recheck that ${label}: ${JSON.stringify(evidence)}`);
      rmSync(snapshot, { recursive: true, force: true });
      clearUpdateRecovery();
    }
  }
  {
    // An older release's plain update rewrites the record's owner and reason (rig: "interrupted update restore
    // failed: …") and leaves it paused with the retained decision. The finisher identifies the transaction by the
    // decision, not by the record's owner, so it still finishes that record.
    const { snapshot, record } = leave();
    writeForeignRecovery({ ...record, owner: { pid: 5151, start: "older-start", nonce: "older-nonce" }, reason: "interrupted update restore failed: execution recovery journal is outside this installation" });
    const rewritten = finisher(async () => undefined);
    const error = await run(rewritten);
    const evidence = { error: error ?? null, after: readUpdateRecovery() ?? null, snapshot: existsSync(snapshot), ran: rewritten.ran };
    assert.ok(error === undefined && readUpdateRecovery() === undefined && !existsSync(snapshot), `a record an older plain update rewrote is still finished: ${JSON.stringify(evidence)}`);
    assert.ok(!rewritten.events.some(event => event.startsWith("global:install:")), `nothing is rolled back: ${JSON.stringify(evidence)}`);
    rmSync(snapshot, { recursive: true, force: true });
    clearUpdateRecovery();
  }
  {
    // A second finisher that finds the closure held by another process waits a bounded time, then leaves: it
    // returns while the other holder still has the closure, with the record and snapshot as they were and no
    // effect run. The holder is another process, as a concurrent update or finisher is.
    const { snapshot, record } = leave();
    const workspace = fileURLToPath(import.meta.resolve("@cotal-ai/workspace"));
    const holderEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_UPDATE_CLOSURE_")));
    const holder = spawn(process.execPath, ["--input-type=module", "-e",
      `const ws = await import(${JSON.stringify(pathToFileURL(workspace).href)}); const release = ws.claimUpdateClosureAccess(true);
       process.stdout.write("held\\n"); setTimeout(() => { release(); process.exit(0); }, 45_000);`], { env: holderEnv, stdio: ["ignore", "pipe", "pipe"] });
    let holderErr = "";
    holder.stderr.on("data", bytes => { holderErr += bytes; });
    const held = await new Promise<boolean>(done => {
      holder.stdout.on("data", bytes => { if (String(bytes).includes("held")) done(true); });
      holder.once("exit", () => done(false));
    });
    assert.ok(held, `the other process holds the closure: ${holderErr.slice(-800)}`);
    const holderExited = new Promise<void>(done => holder.once("exit", () => done()));
    let holderGone = false;
    void holderExited.then(() => { holderGone = true; });
    const waiting = finisher(async () => undefined);
    const started = Date.now();
    const error = await run(waiting);
    const elapsedMs = Date.now() - started;
    const evidence = { error: error ?? null, elapsedMs, holderGone, ran: waiting.ran, underHold: waiting.underHold, after: readUpdateRecovery() ?? null };
    assert.ok(!holderGone, `the second finisher leaves while the other process still holds the closure: ${JSON.stringify(evidence)}`);
    assert.ok(JSON.stringify(readUpdateRecovery()) === JSON.stringify(record) && existsSync(snapshot), `it leaves the record and snapshot as they were: ${JSON.stringify(evidence)}`);
    assert.ok(!waiting.events.some(event => event.startsWith("global:install:")) && waiting.underHold.length === 0, `it runs no effect: ${JSON.stringify(evidence)}`);
    assert.equal(heldUpdateClosureNonce(), undefined, `it holds no closure afterwards: ${JSON.stringify(evidence)}`);
    holder.kill("SIGKILL");
    await holderExited;
    rmSync(snapshot, { recursive: true, force: true });
    clearUpdateRecovery();
  }
}

// --- a journal another transaction rewrote is not this transaction's to finish ----------------------
// Between activation and cleanup the recovery record changes under another owner. The checks run before
// the snapshot is discarded as well as before the journal is cleared: both stay, and nothing is reported
// as reconciled.
{
  const raced = updateRuntime({
    npm: (args) => args[0] === "view" ? { status: 0, stdout: '"0.13.2"' } : args[0] === "root" ? { status: 0, stdout: "/global/node_modules\n" } : { status: 0 },
  });
  let snapshotPath: string | undefined;
  let foreign: ReturnType<typeof readUpdateRecovery>;
  raced.rt.waitForInstalledGeneration = async () => {
    const mine = readUpdateRecovery()!;
    snapshotPath = mine.snapshot;
    // As another process writes it: the bytes on disk, not through this process's writer.
    writeForeignRecovery({ ...mine, owner: { pid: 4242, start: "other-start", nonce: "other-nonce" }, reason: "another transaction" });
    foreign = readUpdateRecovery();
  };
  raced.rt.collectCompletedConnectorSets = async () => void raced.events.push("collect-connector-sets");
  const code = await executeUpdate(true, raced.rt);
  const after = readUpdateRecovery();
  const evidence = { code, after: after ?? null, snapshot: snapshotPath ?? null, lines: raced.events.filter(event => event.startsWith("out:") || event.startsWith("err:")).slice(-8) };
  assert.ok(snapshotPath && existsSync(snapshotPath), `the snapshot is not discarded under another transaction's journal: ${JSON.stringify(evidence)}`);
  assert.equal(JSON.stringify(after), JSON.stringify(foreign), `the other transaction's journal is left as it is: ${JSON.stringify(evidence)}`);
  assert.ok(!raced.events.some(event => /reconciled/.test(event)) && !raced.events.includes("collect-connector-sets"), `nothing is reported as reconciled: ${JSON.stringify(evidence)}`);
  if (snapshotPath) rmSync(snapshotPath, { recursive: true, force: true });
  clearUpdateRecovery();
}

// --- the parent never rewrites a journal another owner holds before activation ----------------------
{
  let foreign: ReturnType<typeof readUpdateRecovery>;
  const raced = updateRuntime({
    npm: (args) => args[0] === "view" ? { status: 0, stdout: '"0.13.2"' } : args[0] === "root" ? { status: 0, stdout: "/global/node_modules\n" } : { status: 0 },
    spawn: () => {
      const mine = readUpdateRecovery();
      // As another process writes it: the bytes on disk, not through this process's writer.
      if (mine) { writeForeignRecovery({ ...mine, owner: { pid: 4343, start: "other-start", nonce: "other-nonce" }, reason: "another transaction" }); foreign = readUpdateRecovery(); }
      return { status: 0 };
    },
  });
  let snapshotPath: string | undefined;
  raced.rt.waitForInstalledGeneration = async () => { snapshotPath = readUpdateRecovery()?.snapshot; };
  const code = await executeUpdate(true, raced.rt);
  const after = readUpdateRecovery();
  const evidence = { code, after: after ?? null, foreign: foreign ?? null };
  assert.equal(JSON.stringify(after), JSON.stringify(foreign), `a record under another owner is not rewritten as verified: ${JSON.stringify(evidence)}`);
  assert.ok(snapshotPath && existsSync(snapshotPath), `its snapshot is kept: ${JSON.stringify(evidence)}`);
  if (snapshotPath) rmSync(snapshotPath, { recursive: true, force: true });
  clearUpdateRecovery();
}

// --- a plain update clears only the recovery record it read under its pass --------------------------
// At the function boundary: after the plain update releases its extension pass, another updater writes
// its own journal (here from the stub's client refresh, which runs after the release). The plain update's
// final clear must leave that journal.
{
  const plain = updateRuntime({});
  let foreign: ReturnType<typeof readUpdateRecovery>;
  plain.rt.refreshClients = async () => {
    assert.ok(plain.events.includes("release-mutation"), "the pass was released before this point");
    writeUpdateRecovery({ previous: "0.13.1", target: "0.13.2", installed: "0.13.1", phase: "replacing", reason: "another updater", owner: { pid: 4545, start: "other-start", nonce: "other-nonce" } });
    foreign = readUpdateRecovery();
    return [];
  };
  await update({ values: {}, positionals: [], raw: [] }, plain.rt);
  const after = readUpdateRecovery();
  assert.equal(JSON.stringify(after), JSON.stringify(foreign), `the other updater's journal is left: ${JSON.stringify({ after: after ?? null, foreign: foreign ?? null })}`);
  clearUpdateRecovery();
  process.exitCode = undefined;
}

// --- only the first reconcile child of a transaction is marked as its initial activation -----------
// The parent marks the journal just before its first reconcile child; the target retry and the restored
// version's reconcile children start with no marker on the journal.
{
  const seen: Array<{ target: string | undefined; marked: boolean }> = [];
  let call = 0;
  const marked = updateRuntime({
    npm: (args) => args[0] === "view" ? { status: 0, stdout: '"0.13.2"' } : args[0] === "root" ? { status: 0, stdout: "/global/node_modules\n" } : { status: 0 },
    spawn: (_file, _args, env) => {
      seen.push({ target: env.COTAL_UPDATE_TARGET_VERSION, marked: readUpdateRecovery()?.initialActivation !== undefined });
      // The first child fails, so the parent retries the target and then restores the previous version.
      return call++ === 0 ? { status: 1, stderr: "first reconcile failed" } : { status: 0 };
    },
  });
  marked.rt.beforeInitialReconcile = () => { const id = markInitialActivation({ version: "0.13.2" }); marked.events.push(`mark:${id ? "yes" : "no"}`); };
  await executeUpdate(true, marked.rt);
  const evidence = { seen, events: marked.events.filter(event => event.startsWith("mark:")) };
  assert.ok(seen.length >= 2, `the parent started more than one reconcile child: ${JSON.stringify(evidence)}`);
  assert.equal(seen[0]?.marked, true, `the first reconcile child sees the marker: ${JSON.stringify(evidence)}`);
  assert.ok(seen.slice(1).every(row => !row.marked), `no later reconcile child (target retry, restored version) sees it: ${JSON.stringify(evidence)}`);
  assert.deepEqual(evidence.events, ["mark:yes"], `the parent marks exactly once: ${JSON.stringify(evidence)}`);
  clearUpdateRecovery();
  process.exitCode = undefined;
}

// --- a first child that takes the marker and dies leaves the retry with ordinary strict behaviour -----
{
  const seen: boolean[] = [];
  let call = 0;
  const dies = updateRuntime({
    npm: (args) => args[0] === "view" ? { status: 0, stdout: '"0.13.2"' } : args[0] === "root" ? { status: 0, stdout: "/global/node_modules\n" } : { status: 0 },
    spawn: () => {
      const record = readUpdateRecovery();
      seen.push(record?.initialActivation !== undefined);
      // The first child takes the marker (as a bound child would) and then dies without an outcome.
      if (call++ === 0 && record) { const { initialActivation: _taken, ...rest } = record; writeUpdateRecovery(rest); return { status: null, error: "killed" }; }
      return { status: 0 };
    },
  });
  dies.rt.beforeInitialReconcile = () => { markInitialActivation({ version: "0.13.2" }); };
  await executeUpdate(true, dies.rt);
  assert.ok(seen[0] === true && seen.slice(1).every(marked => !marked), `after the first child died, no later child sees a marker: ${JSON.stringify(seen)}`);
  clearUpdateRecovery();
  process.exitCode = undefined;
}

// --- from a source checkout, the --self hint says it installs a separate global copy -------------
{
  const npm = (args: string[]) => ({ status: 0, stdout: args[0] === "view" ? '"0.13.2"' : "" });
  const fromCheckout = updateRuntime({ npm, checkout: true });
  assert.equal(await executeUpdate(false, fromCheckout.rt), 0);
  assert.ok(fromCheckout.events.some((event) => event.startsWith("out:") && event.includes("cotal update --self") && event.replace(/\s+/g, " ").includes("separate global copy")), "the checkout hint names the separate global copy");
  const released = updateRuntime({ npm });
  assert.equal(await executeUpdate(false, released.rt), 0);
  assert.ok(!released.events.some((event) => event.replace(/\s+/g, " ").includes("separate global copy")), "an installed CLI keeps the plain --self hint");
  let out = "";
  const realWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((s: string) => ((out += s), true)) as typeof process.stdout.write;
  try {
    await update({ values: { check: true, plain: true }, positionals: [], raw: ["--check", "--plain"] }, updateRuntime({ npm, checkout: true }).rt);
  } finally {
    process.stdout.write = realWrite;
  }
  assert.ok(out.includes("cotal update --self") && out.replace(/\s+/g, " ").includes("separate global copy"), `update --check from a checkout gives the same hint: ${out}`);
}

// The exact global package root is verified before re-exec; a mismatched install is refused.
{
  const root = mkdtempSync(join(tmpdir(), "cotal-update-global-"));
  const pkg = join(root, "cotal-ai");
  try {
    mkdirSync(join(pkg, "dist"), { recursive: true });
    writeFileSync(join(pkg, "dist", "cotal.js"), "#!/usr/bin/env node\n");
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "cotal-ai", version: "0.13.2", bin: { cotal: "./dist/cotal.js" } }));
    assert.equal(verifyGlobalEntry(root, "0.13.2"), realpathSync(join(pkg, "dist", "cotal.js")));
    assert.throws(() => verifyGlobalEntry(root, "0.13.3"), /expected cotal-ai@0.13.3/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// --- current --self never installs; bound child asserts version and runs reconcile-only ------------
{
  const current = updateRuntime({});
  assert.equal(await executeUpdate(true, current.rt), 0);
  assert.ok(current.events.includes("reconcile"));
  assert.ok(!current.events.some((event) => event.startsWith("global:install")));
  current.rt.waitForInstalledGeneration = async () => { throw new Error("ordinary update must not wait for a replacement"); };
  assert.equal(await executeUpdate(false, current.rt), 0);

  const child = updateRuntime({ env: { COTAL_UPDATE_TARGET_VERSION: "0.13.1", COTAL_UPDATE_PARENT: "99" } });
  child.rt.waitForInstalledGeneration = async version => {
    assert.equal(version, "0.13.1");
    child.events.push("generation-ready");
  };
  assert.equal(await executeUpdate(false, child.rt), 0);
  assert.ok(child.events.indexOf("generation-ready") < child.events.indexOf("report-running-manager"), "replacement daemon readiness precedes continuity");
  assert.deepEqual(child.events.filter((event) => event === "reconcile" || event.startsWith("npm:")), ["reconcile"]);

  const unavailable = updateRuntime({ env: { COTAL_UPDATE_TARGET_VERSION: "0.13.1", COTAL_UPDATE_PARENT: "99" } });
  unavailable.rt.waitForInstalledGeneration = async () => { throw new Error("daemon did not restore its hosted Managers before the deadline"); };
  assert.equal(await executeUpdate(false, unavailable.rt), 1);
  assert.ok(!unavailable.events.includes("report-running-manager") && !unavailable.events.includes("reconcile"), "failed activation leaves continuity and every connector write untouched");
  assert.ok(unavailable.events.some(event => event.includes("installed daemon generation:")));

  const journalHome = mkdtempSync(join(tmpdir(), "kernel-update-journal-"));
  const priorJournalHome = process.env.COTAL_HOME;
  process.env.COTAL_HOME = journalHome;
  try {
    writeUpdateRecovery({ previous: "0.13.0", target: "0.13.1", installed: "0.13.0", phase: "replacing", reason: "journaled parent" });
    const journaled = updateRuntime({ env: { COTAL_UPDATE_TARGET_VERSION: "0.13.1", COTAL_UPDATE_PARENT: "99" } });
    journaled.rt.waitForInstalledGeneration = async () => {
      assert.equal(readUpdateRecovery()?.phase, "verified-ready", "journal is verified only after reconciliation");
      journaled.events.push("generation-ready");
    };
    assert.equal(await executeUpdate(false, journaled.rt), 0);
    assert.ok(journaled.events.indexOf("report-running-manager") < journaled.events.indexOf("reconcile"), "journaled child observes continuity before connector writes");
    assert.ok(journaled.events.indexOf("reconcile") < journaled.events.indexOf("generation-ready"), "journaled parent reconciles before releasing the installed generation");
    clearUpdateRecovery();

    // The daemon's own update shares the daemon's service control group, so it must end before
    // the restart it causes: it reconciles, leaves the journal unverified and never waits.
    writeUpdateRecovery({ previous: "0.13.0", target: "0.13.1", installed: "0.13.0", phase: "replacing", reason: "journaled parent" });
    const unattended = updateRuntime({ env: { COTAL_UPDATE_TARGET_VERSION: "0.13.1", COTAL_UPDATE_PARENT: "99", COTAL_AUTO_UPDATE: "1" } });
    unattended.rt.waitForInstalledGeneration = async () => { assert.fail("an unattended update child must not wait for the restart that would stop it"); };
    assert.equal(await executeUpdate(false, unattended.rt), 0);
    assert.ok(unattended.events.includes("reconcile"), "unattended child still reconciles the installed generation");
    assert.equal(readUpdateRecovery()?.phase, "replacing", "unattended child leaves activation to its parent's cleared journal");
    clearUpdateRecovery();

    writeUpdateRecovery({ previous: "0.13.0", target: "0.13.1", installed: "0.13.0", phase: "replacing", reason: "scoped parent" });
    const scoped = updateRuntime({ env: { COTAL_UPDATE_TARGET_VERSION: "0.13.1", COTAL_UPDATE_PARENT: "99", COTAL_AUTO_UPDATE: "1" } });
    scoped.rt.adoptUpdateChild = async () => true;
    scoped.rt.waitForInstalledGeneration = async () => {
      assert.equal(readUpdateRecovery()?.phase, "verified-ready");
      scoped.events.push("generation-ready");
    };
    assert.equal(await executeUpdate(false, scoped.rt), 0);
    assert.ok(scoped.events.indexOf("generation-ready") > scoped.events.indexOf("reconcile"), "scoped automatic child verifies the restarted daemon after reconciliation");
    scoped.rt.waitForInstalledGeneration = async () => { throw new Error("target daemon unavailable"); };
    assert.equal(await executeUpdate(false, scoped.rt), 1, "failed automatic activation returns to parent rollback");
    clearUpdateRecovery();
  } finally {
    if (priorJournalHome === undefined) delete process.env.COTAL_HOME; else process.env.COTAL_HOME = priorJournalHome;
    rmSync(journalHome, { recursive: true, force: true });
  }

  const wrongChild = updateRuntime({ env: { COTAL_UPDATE_TARGET_VERSION: "0.13.2", COTAL_UPDATE_PARENT: "99" } });
  assert.equal(await executeUpdate(false, wrongChild.rt), 1);
  assert.ok(!wrongChild.events.includes("reconcile"));

  for (const env of [
    { COTAL_UPDATE_TARGET_VERSION: "0.13.1" },
    { COTAL_UPDATE_PARENT: "99" },
    { COTAL_UPDATE_TARGET_VERSION: "0.13.1", COTAL_UPDATE_PARENT: "98" },
  ]) {
    const invalid = updateRuntime({ env });
    invalid.rt.waitForInstalledGeneration = async () => { assert.fail("unbound markers cannot enter the daemon wait"); };
    assert.equal(await executeUpdate(false, invalid.rt), 1);
    assert.ok(!invalid.events.includes("reconcile"), "partial/wrong child marker fails before mutation");
  }
}

// Ordinary add ignores ambient update state; the internal route requires its real parent and package tuple.
{
  const prior = process.env[EXT_UPDATE_PARENT_ENV];
  process.env[EXT_UPDATE_PARENT_ENV] = String(process.ppid);
  try {
    await assert.rejects(
      ext({ values: {}, positionals: ["add", "https://example.invalid/ext.tgz"], raw: [] }),
      (e: unknown) => isCommandFailure(e) && e.outcome === "refused" && e.code === "USAGE_INVALID" &&
        e.message.includes("prefix a relative folder with ./") && !e.message.includes("example.invalid"),
    );
    process.env[EXT_UPDATE_PARENT_ENV] = "0";
    await assert.rejects(
      ext({ values: {}, positionals: ["__update-add", "expected-package", "actual-package"], raw: [] }),
      /must be launched by its recorded parent/,
    );

    const priorXdg = process.env.XDG_CONFIG_HOME;
    const xdg = mkdtempSync(join(tmpdir(), "cotal-update-child-"));
    process.env.XDG_CONFIG_HOME = xdg;
    const release = claimExtensionUpdatePass();
    try {
      const cli = join(import.meta.dirname, "..", "..", "..", "bin", "cotal.ts");
      const child = spawnSync(
        process.execPath,
        [...process.execArgv, cli, "ext", "__update-add", "expected-package", "actual-package"],
        {
          encoding: "utf8",
          env: {
            ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))),
            COTAL_SKIP_CONNECTOR_SEED: "1",
            [EXT_UPDATE_PARENT_ENV]: String(process.pid),
          },
        },
      );
      assert.equal(child.status, 1);
      assert.match(child.stderr, /recorded extension expected-package now resolves to actual-package/);
    } finally {
      release();
      rmSync(xdg, { recursive: true, force: true });
      if (priorXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = priorXdg;
    }
  } finally {
    if (prior === undefined) delete process.env[EXT_UPDATE_PARENT_ENV];
    else process.env[EXT_UPDATE_PARENT_ENV] = prior;
  }
}

// Exercise the registered update metadata through the real dispatcher. Only run is replaced:
// the observer avoids npm mutations; full-updater behavior is covered by terminal replays.
{
  const { Registry } = await import("@cotal-ai/core");
  const { recordMesh, setCurrent, getCurrent } = await import("@cotal-ai/workspace");
  const { runCli } = await import("../src/command.js");
  const { prepareCatalogCommand } = await import("../src/commands/sync.js");
  const home = mkdtempSync(join(tmpdir(), "cotal-update-catalog-"));
  const priorHome = process.env.COTAL_HOME;
  const idp = "https://expired.example/api/auth";
  let catalogCalls = 0;
  const provider: Pick<import("@cotal-ai/core").AuthProvider, "kind" | "name" | "prepareSpaceCatalogs"> = {
    kind: "auth-provider",
    name: "update-catalog-smoke",
    async prepareSpaceCatalogs() {
      catalogCalls++;
      return [{
        account: { idpUrl: idp, issuer: "https://expired.example", sub: "fixture", ownerKey: "fixture", catalogUrl: "https://expired.example/spaces" },
        state: "failed",
        error: "fixture catalog refused: HTTP 401",
      }];
    },
  };
  process.env.COTAL_HOME = home;
  registry.register(provider);
  try {
    recordMesh({
      space: "expired", server: "nats://127.0.0.1:1", root: home, mode: "user", origin: "catalog", catalogOwner: "fixture",
      userAuth: { provider: "cotal", idp: { url: idp, issuer: "https://expired.example", audience: "fixture" }, remote: true, sentinelCredsPath: join(home, "sentinel.creds") },
      ts: new Date(0).toISOString(),
    });
    setCurrent("expired");
    await assert.rejects(prepareCatalogCommand({ positionals: [], values: {}, raw: [] }), /fixture catalog refused: HTTP 401/);
    assert.equal(catalogCalls, 1, "the expired selected account is a live catalogue-gate control");
    const registered = registry.resolve<Command>("command", "update");
    for (const flags of [[], ["--self"], ["--space", "expired"], ["--self", "--space", "expired", "--server", "nats://127.0.0.1:1", "--creds", join(home, "fixture.creds")]]) {
      catalogCalls = 0;
      let entered = false;
      let exitCode: number | undefined;
      const stopped = new Error("fixture process.exit");
      const exit = process.exit;
      const probe = new Registry();
      probe.register({ ...registered, async run(args) {
        entered = true;
        assert.deepEqual(args.raw, flags, "update keeps its parsed selector and self flags");
      } } as Command);
      process.exit = ((code?: number) => { exitCode = code ?? 0; throw stopped; }) as never;
      try {
        await runCli(probe, ["update", ...flags]);
      } catch (error) {
        if (error !== stopped) throw error;
      } finally {
        process.exit = exit;
      }
      assert.equal(exitCode, undefined, "update dispatch reaches its own continuity checks without catalogue authentication");
      assert.equal(entered, true, "update invokes its own command after parsing");
      assert.equal(catalogCalls, 0, "update dispatch does not refresh account catalogues");
      assert.equal(getCurrent(), "expired", "update dispatch preserves the recorded mesh selection");
    }
  } finally {
    registry.unregister("auth-provider", provider.name);
    if (priorHome === undefined) delete process.env.COTAL_HOME;
    else process.env.COTAL_HOME = priorHome;
    rmSync(home, { recursive: true, force: true });
  }
}

{
  // A refused selection among several live managers is restated as the choice, with each manager
  // and the caller's own command again with `--on` for it. Other failures pass through untouched.
  const { CommandFailure, commandFailureReport, renderReport } = await import("@cotal-ai/workspace");
  const { managerChoiceFailure } = await import("../src/lib/manager-choice.js");
  const { displayCmd } = await import("../src/lib/self-exec.js");
  const refusal = new CommandFailure("refused", "PERMISSION_DENIED", 'signed in, but the exchange for actor "cli" (view "manager-caller") was refused: manager-caller selection found 2 live remote manager candidates for owner u_own (aaa1, bbb2); exactly one is required, so name one with --on <instanceId>');
  const roster = [
    { card: { id: "u_own.manager_aaa1", name: "manager", kind: "endpoint", meta: { host: "box-a" } }, status: "idle", activity: "supervisor (orca)", runtime: { id: "r", startedAt: Date.UTC(2026, 9, 1), source: "process" }, ts: 0 },
    { card: { id: "u_own.manager_bbb2", name: "manager", kind: "endpoint" }, status: "idle", ts: 0 },
  ] as unknown as import("@cotal-ai/core").Presence[];
  const restated = await managerChoiceFailure(refusal, async () => roster, ["stop", "--name", "x y", "--json"]);
  assert.ok(restated, "the several-live refusal is restated");
  assert.equal(restated.outcome, "refused", "the outcome is kept");
  assert.equal(restated.code, "PERMISSION_DENIED", "the code is kept");
  assert.deepEqual((restated.native?.detail as { managers: unknown }).managers, [
    { name: "box-a/orca", instanceId: "aaa1", host: "box-a", activity: "supervisor (orca)", runtime: "orca", terminal: null, since: "2026-10-01T00:00:00.000Z" },
    { name: "manager", instanceId: "bbb2", host: null, activity: null, runtime: null, terminal: null, since: null },
  ], "each manager carries what its presence reports, and nothing it does not; one without a name shows as <host>/<runtime>, and a presence that does not say whether a terminal attaches reports neither way");
  assert.equal(restated.remedy, `rerun it on one: ${displayCmd()} stop --name 'x y' --json --on box-a/orca or ${displayCmd()} stop --name 'x y' --json --on bbb2`, "the Next reruns the caller's own command with --on for each manager, by the shortest value that picks it");
  const runRestated = await managerChoiceFailure(refusal, async () => roster, ["run", "--json"]);
  assert.equal(runRestated?.remedy, `rerun it on one: ${displayCmd()} run --json --on aaa1 or ${displayCmd()} run --json --on bbb2`, "a hosted run verb is pinned by the instance id, which is the only --on that verb accepts");
  const priorRun = findCommand(registry.all<Command>("command"), "run");
  if (priorRun === undefined) registry.register({ kind: "command", name: "run", aliases: ["r"], summary: "fixture", run: async () => {} } as Command);
  try {
    const aliasRestated = await managerChoiceFailure(refusal, async () => roster, ["r", "--json"]);
    assert.equal(aliasRestated?.remedy, `rerun it on one: ${displayCmd()} r --json --on aaa1 or ${displayCmd()} r --json --on bbb2`, "a registered alias of run is pinned by instance id too");
    const showAlias = await managerChoiceFailure(refusal, async () => roster, ["r", "show", "run-1", "--json"]);
    assert.equal(showAlias?.remedy, `rerun it on one: ${displayCmd()} r show run-1 --json --on aaa1 or ${displayCmd()} r show run-1 --json --on bbb2`, "the alias keeps the instance id on show");
    for (const argv of [["run", "start", "flow.ts"], ["run", "list"], ["r", "ps"], ["run", "amend", "run-1", "step"], ["--json", "run"], ["--json", "r", "resume", "run-1"], ["cotal", "--plain", "run", "show", "run-1"]]) {
      const hosted = await managerChoiceFailure(refusal, async () => roster, argv);
      assert.match(hosted?.remedy ?? "", /--on aaa1 or .+--on bbb2$/, `${argv.join(" ")} is a hosted run verb, so both pins are instance ids`);
      assert.doesNotMatch(hosted?.remedy ?? "", /box-a\/orca/, `${argv.join(" ")} does not suggest the host/runtime selector`);
    }
    for (const argv of [["run", "validate", "flow.ts"], ["r", "plan", "flow.ts"], ["run", "simulate", "flow.ts"], ["run", "turns"], ["run", "yield", "turn-1"], ["run", "revoke", "run-1"], ["run", "check", "run-1", "flow.ts"], ["run", "show", "run-1", "--local"], ["--json", "run", "--local"]]) {
      const offline = await managerChoiceFailure(refusal, async () => roster, argv);
      assert.match(offline?.remedy ?? "", /--on box-a\/orca/, `${argv.join(" ")} is not a hosted run verb, so it keeps the short selector`);
    }
    const otherCommand = await managerChoiceFailure(refusal, async () => roster, ["--json", "ps"]);
    assert.match(otherCommand?.remedy ?? "", /--on box-a\/orca/, "a leading flag on a command other than run still uses the short selector");
  } finally {
    if (priorRun === undefined) registry.unregister("command", "run");
  }
  const shown = renderReport(commandFailureReport(restated), "plain");
  assert.match(shown, /Live managers[\s\S]*Manager\s+Instance[\s\S]*box-a\/orca\s+aaa1\s+box-a\s+supervisor \(orca\)\s+2026-10-01T00:00:00\.000Z/, "the report lists each manager on its own row, by name first");
  const reported = [{ ...(roster[0] as unknown as { card: Record<string, unknown> }), card: { ...(roster[0] as unknown as { card: Record<string, unknown> }).card, meta: { host: "box-a", terminal: "none" } } }] as unknown as import("@cotal-ai/core").Presence[];
  const said = await managerChoiceFailure(refusal, async () => reported, ["ps"]);
  assert.equal(((said?.native?.detail as { managers: { terminal: unknown }[] }).managers[0])?.terminal, "none", "a manager that reports no terminal attach is carried as reporting none");
  const unread = await managerChoiceFailure(refusal, async () => { throw new Error("no roster"); }, ["ps"]);
  assert.deepEqual((unread?.native?.detail as { managers: { instanceId: string }[] }).managers.map((m) => m.instanceId), ["aaa1", "bbb2"], "an unreadable roster still names the instance ids");
  let read = false;
  const other = await managerChoiceFailure(new CommandFailure("refused", "PERMISSION_DENIED", "manager-caller selection found no manager candidate for owner u_own"), async () => { read = true; return roster; }, ["ps"]);
  assert.equal(other, undefined, "any other refusal passes through");
  assert.equal(read, false, "and reads no roster");
}

{
  // A manager shows by the name it was started with, or by <host>/<runtime> without one. A `--on`
  // that picks no single manager is restated with the command again on each candidate, replacing
  // the `--on` the caller gave in either spelling.
  const { ManagerPinUnmatched, managerChoiceFailure } = await import("../src/lib/manager-choice.js");
  const { managerLabel } = await import("@cotal-ai/workspace/control");
  const { displayCmd } = await import("../src/lib/self-exec.js");
  const row = (name: string, meta: Record<string, string>, activity?: string) => ({ card: { id: "u_own.manager_x", name, kind: "endpoint", role: "manager", meta }, status: "idle", ...(activity ? { activity } : {}), ts: 0 }) as unknown as import("@cotal-ai/core").Presence;
  assert.equal(managerLabel(row("factory", { host: "pc" }, "supervisor (tmux)")), "factory", "a named manager shows by its name");
  assert.equal(managerLabel(row("manager", { host: "pc" }, "supervisor (tmux)")), "pc/tmux", "an unnamed one shows by <host>/<runtime>");
  assert.equal(managerLabel(row("manager", { host: "pc" }, "busy")), "pc", "without a runtime in its activity, by its host");
  assert.equal(managerLabel(row("manager", {}, "supervisor (orca)")), "orca", "without a host, as a manager started by a cotal before 0.100.0, by its runtime");
  assert.equal(managerLabel(row(" ", { host: "pc" }, "supervisor (tmux)")), "pc/tmux", "a whitespace manager name is shown by <host>/<runtime>");
  assert.equal(managerLabel(row("", { host: "pc" }, "supervisor (tmux)")), "pc/tmux", "an empty manager name is shown by <host>/<runtime>");
  assert.equal(managerLabel(row("\n", { host: "pc" }, "supervisor (tmux)")), "pc/tmux", "a newline manager name is shown by <host>/<runtime>");
  assert.equal(managerLabel(row(" ada", { host: "pc" }, "supervisor (tmux)")), " ada", "a manager name with a leading space stays");
  assert.equal(managerLabel(row(" ", {})), "u_own.manager_x", "a whitespace manager name with no host or runtime is the id");
  const { CommandFailure, commandFailureReport, renderReport } = await import("@cotal-ai/workspace");
  const hostless = new CommandFailure("refused", "PERMISSION_DENIED", "2 of your managers are live, and this command needs exactly one of them", { native: { detail: { managers: [{ name: "orca", instanceId: "c".repeat(30), host: null, activity: "supervisor (orca)", since: null }] } } });
  assert.match(renderReport(commandFailureReport(hostless), "plain"), /orca\s+c{30}\s+not reported \(started by an older cotal\)\s+supervisor \(orca\)/, "a manager with no host in its presence reads as started by an older cotal, not as a bare dash");
  const candidates = [
    { name: "factory", instanceId: "a".repeat(30), host: "pc", activity: "supervisor (tmux)", runtime: "tmux", terminal: "none" as const, since: null },
    { name: "pc/pty", instanceId: "b".repeat(30), host: "pc", activity: "supervisor (pty)", runtime: "pty", terminal: "stream" as const, since: null },
  ];
  const ambiguous = new ManagerPinUnmatched("pc", candidates, 2);
  assert.equal(ambiguous.code, "TARGET_AMBIGUOUS", "a value that matches several managers is ambiguous");
  assert.equal(new ManagerPinUnmatched("nosuch", candidates, 0).code, "TARGET_NOT_FOUND", "one that matches none names no target");
  const restated = await managerChoiceFailure(ambiguous, async () => { throw new Error("not read"); }, ["ps", "--on", "pc", "--json"]);
  assert.equal(restated?.remedy, `rerun it on one: ${displayCmd()} ps --on factory --json or ${displayCmd()} ps --on pc/pty --json`, "the Next replaces the caller's --on with the name of each candidate");
  const equals = await managerChoiceFailure(ambiguous, async () => { throw new Error("not read"); }, ["ps", "--on=pc"]);
  assert.equal(equals?.remedy, `rerun it on one: ${displayCmd()} ps --on factory or ${displayCmd()} ps --on pc/pty`, "and replaces an --on=<value> the same way");
  assert.equal(await managerChoiceFailure(new ManagerPinUnmatched("x", [], 0), async () => [], ["ps", "--on", "x"]), undefined, "with no manager to offer, the refusal stands as it is");

  // The question's rows carry the backend, so the choice is informed BEFORE a launch: picking a
  // manager whose runtime streams no terminal is what sent an operator through a complete launch to
  // a partial failure, and the row that offered it said only `supervisor (tmux)`.
  const { managerOptions } = await import("../src/lib/manager-choice.js");
  const hints = managerOptions(candidates).options.map((option) => option.hint);
  assert.match(hints[0]!, /tmux · no terminal attach/, "an external runtime's row says no terminal attaches to its seats");
  assert.match(hints[1]!, /pty · terminal attach/, "a pty manager's row says one does");
  assert.doesNotMatch(hints.join("\n"), /supervisor \(/, "the runtime cell replaces the activity line it was read from, rather than repeating it");
  const unreported = managerOptions([{ ...candidates[0]!, terminal: null }]).options[0]!.hint;
  assert.match(unreported, /tmux · terminal attach not reported/, "a manager that does not report it is shown as not reporting it, never as attachable");
  const activityOnly = managerOptions([{ ...candidates[0]!, runtime: null, activity: "busy", terminal: null }]).options[0]!.hint;
  assert.match(activityOnly, /busy/, "and one whose presence carries no runtime keeps the activity it does carry");
}

{
  // The question offers the managers a refused selection names by what presence shows: the name, or
  // <host>/<runtime> without one, most recently started first, with the instance id and host in each
  // hint. A roster read that is refused leaves the instance ids and says why above the question.
  const { CommandFailure } = await import("@cotal-ai/workspace");
  const { managerOptions } = await import("../src/lib/manager-choice.js");
  const { severalLive } = await import("@cotal-ai/workspace/control");
  const [tmuxNew, named, orca, tmuxOld] = ["2xs0pq4rk85tv8jbn3u5141f5cx943m", "66m64nqra6qn8q6xlakgpiwelikogaw", "ggpyg3ywn99ar1oj6bm0x96x4i3a2l", "r28s306ioyo368fsrkdhro2bxjb6b36"];
  const selection = `signed in, but the exchange for actor "cli" (view "manager-caller") was refused: manager-caller selection found 4 live remote manager candidates for owner u_own (${tmuxNew}, ${named}, ${orca}, ${tmuxOld}); exactly one is required, so name one with --on <instanceId>`;
  const refusal = new CommandFailure("refused", "PERMISSION_DENIED", selection);
  const row = (id: string, name: string, activity: string, meta: Record<string, string>, startedAt?: number) => ({ card: { id: `u_own.manager_${id}`, name, kind: "endpoint", role: "manager", meta }, status: "idle", activity, ...(startedAt ? { runtime: { id: "r", startedAt, source: "process" } } : {}), ts: 0 }) as unknown as import("@cotal-ai/core").Presence;
  const roster = [
    row(tmuxNew, "manager", "supervisor (tmux)", {}, Date.UTC(2026, 9, 23)),
    row(named, "n7401ze", "supervisor (pty)", { host: "david-n7401ze" }, Date.UTC(2026, 9, 27)),
    row(orca, "manager", "supervisor (orca)", { host: "netcup-vps" }, Date.UTC(2026, 9, 25)),
    row(tmuxOld, "manager", "supervisor (tmux)", {}),
  ];
  const read = await severalLive(refusal, async () => roster);
  assert.equal(read?.unread, undefined, "a roster that is read leaves nothing to explain");
  const { options } = managerOptions(read?.managers ?? []);
  assert.deepEqual(options.map((o) => o.label), ["n7401ze", "netcup-vps/orca", "tmux", "tmux"], "each manager is offered by its name or <host>/<runtime>, never by its instance id, most recently started first");
  assert.deepEqual(options.map((o) => o.hint.split(" · ").slice(0, 2)), [[named, "david-n7401ze"], [orca, "netcup-vps"], [tmuxNew, "host not reported (started by an older cotal)"], [tmuxOld, "host not reported (started by an older cotal)"]], "each hint starts with the instance id and the host");
  assert.match(options[0]!.hint, / · most recent$/, "the first is marked most recent");

  const denied = new CommandFailure("refused", "PERMISSION_DENIED", 'the connection the auth service of cotal_cloud minted for your user may not read the presence bucket or the channel registry with one batched read: Permissions Violation for Publish to "$JS.API.DIRECT.GET.KV_cotal_channels_cotal_cloud"', {
    remedy: "update the auth service of cotal_cloud to a release whose agent profile grants $JS.API.DIRECT.GET.KV_cotal_channels_cotal_cloud",
  });
  const unread = await severalLive(refusal, async () => { throw denied; });
  assert.deepEqual(unread?.managers.map((m) => m.instanceId), [tmuxNew, named, orca, tmuxOld], "a refused roster read still names the choice by instance id");
  assert.equal(unread?.unread, `names unavailable: ${denied.message}; ${denied.remedy}`, "and says why, with the refusal's message and its remedy");
  const asked = spawnSync(process.execPath, [...process.execArgv, join(import.meta.dirname, "manager-question.fixture.ts"), selection, denied.message, denied.remedy!], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("COTAL_"))), NO_COLOR: "1" },
  });
  const shown = asked.stderr.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\n[│ ]*/g, " ");
  assert.match(shown, /names unavailable: the connection the auth service of cotal_cloud minted for your user may not read .* update the auth service of cotal_cloud to a release whose agent profile grants .*4 of your managers are live\. Which one should run this\?/, `the question says why above itself, rather than offering bare ids with no reason: ${asked.stderr}`);
}

{
  // A bare spawn runs the application in this terminal; a manager runs it only with -d or --on.
  // This process has no terminal, so an attaching launch is refused and a spawn in this terminal is not.
  const { validateSpawnArguments } = await import("../src/commands/spawn.js");
  const { spawnUsesManager } = await import("../src/lib/spawn-defaults.js");
  assert.equal(spawnUsesManager({}), false, "a bare spawn asks no manager");
  assert.equal(spawnUsesManager({ detach: true }), true, "-d hands the launch to a manager");
  assert.equal(spawnUsesManager({ on: "a".repeat(30) }), true, "and so does --on");
  const refusal = (values: Record<string, unknown>) => {
    try { validateSpawnArguments({ values, positionals: [], raw: [] } as never); return undefined; } catch (error) { return error as { code?: string; message: string; remedy?: string }; }
  };
  assert.equal(refusal({}), undefined, "a bare spawn without a terminal is not refused as a managed attachment");
  const json = refusal({ json: true });
  assert.equal(json?.code, "USAGE_INVALID", "a bare spawn with --json is refused");
  assert.match(json?.message ?? "", /a spawn in this terminal takes no structured receipt/, "because a spawn in this terminal writes no receipt");
  assert.match(json?.remedy ?? "", /add -d/, "and the Next adds -d");
  assert.equal(refusal({ json: true, detach: true }), undefined, "with -d, --json is a manager's receipt");
  const spawnCommand = findCommand(registry.all<Command>("command"), "spawn")!;
  const restart = ["--restarts", "2", "--restart-window", "1000"];
  for (const [placement, change] of [[[], "add -d"], [["--foreground"], "replace --foreground with -d"]] as const) {
    const preview = ["--dry-run", "--json"];
    const denied = refusal(parseCommandArgs(spawnCommand, [...placement, ...restart, ...preview]).values);
    assert.equal(denied?.code, "USAGE_INVALID");
    assert.equal(denied.remedy, `${change} to keep restart supervision, or omit --restarts and --restart-window to launch in this terminal`);
    assert.doesNotThrow(() => validateSpawnArguments(parseCommandArgs(spawnCommand, ["-d", ...restart, ...preview])), "the managed retry keeps both restart flags");
    assert.doesNotThrow(() => validateSpawnArguments(parseCommandArgs(spawnCommand, [...placement, ...preview])), "the direct retry omits both restart flags");
  }
  assert.match(refusal({ on: "a".repeat(30) })?.message ?? "", /attaching to a manager's launch needs usable input and output terminals/, "--on without -d attaches, which needs terminals");
}

{
  // A host that granted a managed agent other channels than it asked for: the receipt shows what was
  // granted on one line, and the result `--json` writes carries both lists.
  const { managedLaunchView } = await import("../src/commands/spawn.js");
  const { managedLaunchAcl } = await import("@cotal-ai/workspace/launch");
  const { renderReport } = await import("@cotal-ai/workspace");
  const acl = { requested: { allowSubscribe: [">"], allowPublish: [">"] }, effective: { allowSubscribe: ["general"], allowPublish: [] } };
  assert.deepEqual(managedLaunchAcl(acl), acl, "the manager's acl field is carried as it was sent");
  assert.equal(managedLaunchAcl(undefined), null, "a launch without one carries null");
  assert.equal(managedLaunchAcl({ requested: acl.requested }), undefined, "one that cannot be read is told apart from none");
  const result = { kind: "managed-launch", name: "worker", id: "u_own.worker", lifecycleUid: "a".repeat(26), space: "demo", managerInstanceId: "b".repeat(26), harness: "probe", runtime: "pty", role: null, request: null, intent: null, readiness: "joined", requestedModel: null, detached: true, streamsTerminal: true } as const;
  const narrowed = renderReport(managedLaunchView({ ...result, acl }), "plain");
  assert.match(narrowed, /Granted:\s+read general [·-] post none; asked for read > [·-] post >\n/, "the receipt lists what was granted");
  assert.equal(narrowed.match(/Granted/g)?.length, 1, "on one line");
  assert.doesNotMatch(renderReport(managedLaunchView({ ...result, acl: null }), "plain"), /Granted/, "a launch granted what it asked for shows no such line");

  // A seat on a runtime that streams no terminal: the receipt says so where the runtime and the
  // view are named, and its Next is what actually reaches the agent. `attach` is named once, as
  // the thing that is not available, and never offered as a command to run.
  const { displayCmd: cmd } = await import("../src/lib/self-exec.js");
  const external = renderReport(managedLaunchView({ ...result, acl: null, runtime: "orca", detached: false, streamsTerminal: false }), "plain");
  assert.match(external, /Runtime:\s+orca [·-] no terminal stream\n/, "the runtime row says it streams no terminal");
  assert.match(external, /View:\s+not attached; the seat runs in the manager's orca session\n/, "and the view row says where the seat runs instead");
  assert.match(external, new RegExp(`${cmd()} watch --space demo`), "the Next follows the mesh");
  assert.match(external, new RegExp(`${cmd()} send -t worker`), "and gives the agent work over it");
  assert.match(external, /attach is not available here: the orca runtime streams no terminal\./, "and says once that attach is not available");
  assert.doesNotMatch(external, new RegExp(`${cmd()} attach worker`), "never offering the attach command itself");
  const streaming = renderReport(managedLaunchView({ ...result, acl: null, detached: false }), "plain");
  assert.match(streaming, /View:\s+attaching to the allocated incarnation\n/, "a streaming runtime still attaches in this terminal");
  assert.match(renderReport(managedLaunchView({ ...result, acl: null, streamsTerminal: null }), "plain"), /Runtime:\s+pty\n/, "a manager too old to report it is shown as before");
}

// Installed POSIX packages identify their prefix through the real package and global bin link.
if (process.platform !== "win32") {
  const temp = mkdtempSync(join(tmpdir(), "cotal-update-prefix-"));
  const prefix = join(temp, "install with spaces");
  const modules = join(prefix, "lib", "node_modules");
  const pkg = join(modules, "cotal-ai");
  const entry = join(pkg, "dist", "cotal.js");
  const bin = join(prefix, "bin", "cotal");
  let checks = 0;
  const check = (value: unknown, label: string): void => { assert.ok(value, label); checks++; };
  const refuses = (fn: () => unknown): void => { assert.throws(fn); checks++; };
  try {
    mkdirSync(join(pkg, "dist"), { recursive: true });
    mkdirSync(join(prefix, "bin"), { recursive: true });
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "cotal-ai", version: "0.13.1", bin: { cotal: "dist/cotal.js" } }));
    writeFileSync(entry, "// fixture entry\n");
    symlinkSync(entry, bin);
    check(installedUpdatePrefix(pkg, bin) === realpathSync(prefix), "bin entry identifies the invoked prefix");
    check(installedUpdatePrefix(pkg, entry) === realpathSync(prefix), "direct entry identifies the same prefix");
    symlinkSync(prefix, join(temp, "alias"));
    check(installedUpdatePrefix(join(temp, "alias/lib/node_modules/cotal-ai"), bin) === realpathSync(prefix), "prefix aliases canonicalize");
    unlinkSync(bin);
    refuses(() => installedUpdatePrefix(pkg, entry));
    const other = join(temp, "other.js");
    writeFileSync(other, "// unrelated entry\n");
    symlinkSync(other, bin);
    refuses(() => installedUpdatePrefix(pkg, entry));
    unlinkSync(bin);
    symlinkSync(entry, bin);
    refuses(() => installedUpdatePrefix(pkg, other));
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "cotal-ai", version: "0.13.1", bin: { cotal: other } }));
    refuses(() => installedUpdatePrefix(pkg, other));
    for (const rel of ["checkout/bin", "cache/_npx/123/node_modules/cotal-ai", "project/node_modules/cotal-ai"]) {
      const local = join(temp, rel);
      mkdirSync(local, { recursive: true });
      check(installedUpdatePrefix(local, join(local, "cotal.js")) === undefined, `${rel} keeps the separate global destination`);
    }
    for (const mode of ["bound", "conflicting-prefix", "wrong-root", "broken-layout"] as const) {
      const r = updateRuntime({
        env: mode === "conflicting-prefix" ? { NPM_CONFIG_PREFIX: temp } : {},
        npm: (args) => args[0] === "view" ? { status: 0, stdout: '"0.13.2"' }
          : { status: 0, stdout: mode === "wrong-root" ? temp : modules },
        spawn: (_file, _args, env) => {
          check(env.npm_config_prefix === realpathSync(prefix), "reconcile child retains the selected prefix");
          return { status: 0 };
        },
      });
      r.rt.installPrefix = () => {
        if (mode === "broken-layout") throw new Error("broken global bin link");
        return realpathSync(prefix);
      };
      check(await executeUpdate(true, r.rt) === (mode === "bound" ? 0 : 1), `${mode} exit`);
      if (mode === "bound") {
        check(r.events.includes(`npm:root -g --prefix ${prefix}`), "root query uses the selected prefix");
        check(r.events.some((e) => e.startsWith("global:install:") && e.includes(`install -g --prefix ${prefix} cotal-ai@0.13.2`)), "installation uses that same prefix");
      } else {
        check(!r.events.some((e) => e.startsWith("claim-global:") || e.startsWith("global:install:")), `${mode} refuses before locking or installing`);
      }
    }
    console.log(`✓ update prefix: ${checks} checks`);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

// --- a surface completer belongs to the runCli call that was given it ---------------------------
// The binary gives one completer per process. A library that calls runCli again in one process must not
// inherit the last call's completer or its finished progress, and a completion that failed is tried again.
{
  const { completeSurface, setSurfaceCompletion } = await import("../src/lib/surface-completion.js");
  const { runCli } = await import("../src/command.js");
  let first = 0, second = 0, attempts = 0;
  const quiet = async (argv: string[], completer?: () => Promise<void>) => {
    const realLog = console.log;
    console.log = () => {};
    try { await runCli(registry, argv, completer ? { completeSurface: completer } : {}); }
    finally { console.log = realLog; }
  };
  setSurfaceCompletion(async () => { first++; });
  await completeSurface(); await completeSurface();
  assert.equal(first, 1, "one completer runs once however many times it is asked");
  await quiet(["ext", "--help"], async () => { second++; });
  assert.equal(second, 1, "the next runCli runs its own completer, not the finished one");
  assert.equal(first, 1, "…and not the one before it");
  await quiet(["ext", "--help"]);
  await completeSurface();
  assert.equal(second, 1, "a runCli given no completer inherits none");
  setSurfaceCompletion(async () => { if (++attempts === 1) throw new Error("surface import failed"); });
  await assert.rejects(completeSurface(), /surface import failed/);
  await completeSurface();
  assert.equal(attempts, 2, "a failed completion is not remembered as done");
  setSurfaceCompletion(undefined);
}

assert.ok(!existsSync(telemetrySettingsPath()), "kernel smoke commands must not create a telemetry install record");
console.log("✓ command-kernel smoke passed");
