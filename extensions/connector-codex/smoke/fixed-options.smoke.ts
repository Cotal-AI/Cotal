/**
 * A Codex seat's approval policy and sandbox held to what its launch allows (SPEC 13.22 "Settings
 * that widen", src/fixed-options.ts), with no broker.
 *
 * The shipped launch builder, launch material reader, option dispatcher, driver and guard run
 * against a scripted app-server (fixed-options-app-server.mjs) that answers as codex-cli 0.170.0 was
 * measured to. A fixed option cannot be widened:
 *  - by `set-option`: only a value the launch names is written, every other value and every value of
 *    a setting the launch does not name is refused before Codex is asked, and an unnamed setting is
 *    listed `locked`;
 *  - by the terminal, or any other client of the app-server: a wider value Codex reports is written
 *    back, and a turn that starts outside the set is interrupted;
 *  - by a relaunch: a launch whose own start value lies outside its set is refused, a thread that
 *    starts outside it fails the start, and a restarted thread is set to the owner's allowed choice
 *    again before it runs a turn.
 *
 * Run: pnpm smoke:codex-fixed-options
 */
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { LAUNCH_MATERIAL_ENV, readLaunchMaterial, widenRefusal, type FixedOptions, type LaunchOpts } from "@cotal-ai/core";
import { CommandRefused, configFromEnv, OPTION_RECORDS_MAX, OptionLane, OptionRefused } from "@cotal-ai/connector-core";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";
import { createCommandLane, type CommandLane } from "../../connector-core/dist/agent-commands.js";
import { AppServerDriver } from "../src/app-server.js";
import { codexConnector } from "../src/extension.js";
import { guardWidening, startRefusal, type FixedPolicy } from "../src/fixed-options.js";
import { codexOptionDispatcher } from "../src/options.js";
import { codexCommands } from "../src/commands.js";

if (process.platform === "win32") skipSuite("managed Codex agents are POSIX-only");

const { check, finish } = createSuite();
const refusal = (f: () => unknown): string => {
  try {
    f();
  } catch (e) {
    return (e as Error).message;
  }
  return "";
};

// --- The policy, in one place (core).
const FIXED: FixedOptions = { "approval-policy": ["untrusted", "on-request"], sandbox: ["read-only", "workspace-write"] };
check("a value the launch names is allowed", widenRefusal(FIXED, "approval-policy", "on-request") === undefined);
check("a value it does not name is refused, naming what it allows", /allows only untrusted, on-request/.test(widenRefusal(FIXED, "approval-policy", "never") ?? ""));
check("a setting it does not name is locked", /did not name this setting/.test(widenRefusal({ sandbox: ["read-only"] }, "approval-policy", "untrusted") ?? ""));
check("an empty map and no map both lock every setting",
  widenRefusal({}, "sandbox", "read-only") !== undefined && widenRefusal(undefined, "sandbox", "read-only") !== undefined);
check("a seat under a role's model policy is locked whatever its map allows", /modelPolicy\.reviewer/.test(widenRefusal(FIXED, "sandbox", "read-only", { policed: "reviewer" }) ?? ""));

// --- The launch path: material only, and a start value outside the set refused.
const sentinel = join(mkdtempSync(join(tmpdir(), "codex-fixed-sc-")), "sentinel.creds");
writeFileSync(sentinel, "sentinel", { mode: 0o600 });
const userAuth = { owner: "o", actor: "a", sentinelCredsPath: sentinel, bearerCmd: ["cmd"] };
const build = (opts: Partial<LaunchOpts>) => codexConnector.buildLaunch({ space: "s", name: "n", events: false, userAuth, ...opts });
const launchPolicy = (opts: Partial<LaunchOpts>): FixedPolicy => ({
  fixed: readLaunchMaterial(build(opts).env?.[LAUNCH_MATERIAL_ENV] as string).fixedOptions,
});
check("the Codex connector enforces approval-policy and sandbox", isDeepStrictEqual(codexConnector.fixedOptions, ["approval-policy", "sandbox"]));
const asking = build({ askPermissions: true, fixedOptions: FIXED });
const materialPath = asking.env?.[LAUNCH_MATERIAL_ENV] as string;
check("the map rides the launch material file", isDeepStrictEqual(readLaunchMaterial(materialPath).fixedOptions, FIXED), readLaunchMaterial(materialPath));
check("and nowhere in the seat's environment", !Object.entries(asking.env ?? {}).some(([k, v]) => k !== LAUNCH_MATERIAL_ENV && /approval-policy|on-request/.test(`${k}=${v}`)), asking.env);
const config = configFromEnv({ ...asking.env, COTAL_SPACE: "s", COTAL_NAME: "n", COTAL_LIFECYCLE_UID: "l".repeat(30) });
check("the session reads it from the material", isDeepStrictEqual(config.fixedOptions, FIXED), config.fixedOptions);
check("a launch with an empty map writes none, and its session reads none",
  readLaunchMaterial(build({ fixedOptions: {} }).env?.[LAUNCH_MATERIAL_ENV] as string).fixedOptions === undefined);
check("a launch that starts outside its set (the never and workspace-write defaults) is refused before anything is written",
  /starts with approval-policy never, which its fixedOptions do not allow \(untrusted, on-request\)/.test(refusal(() => build({ fixedOptions: FIXED }))));
check("a launch whose launch options start inside the set is built",
  refusal(() => build({ fixedOptions: FIXED, launchOptions: { approval_policy: '"on-request"' } })) === "");
check("a launch that names only the sandbox, starting inside it, is built", refusal(() => build({ fixedOptions: { sandbox: ["workspace-write"] } })) === "");
const tampered = join(mkdtempSync(join(tmpdir(), "codex-fixed-mat-")), "material.json");
writeFileSync(tampered, JSON.stringify({ servers: "nats://x", fixedOptions: { sandbox: [] } }), { mode: 0o600 });
check("the session refuses material whose map lists no value for a setting", /invalid fixedOptions/.test(refusal(() => readLaunchMaterial(tampered))));
writeFileSync(tampered, JSON.stringify({ servers: "nats://x", fixedOptions: { sandbox: ["read-only", "read-only"] } }));
check("the session refuses material whose allowed values repeat", /sandbox lists a value twice/.test(refusal(() => readLaunchMaterial(tampered))));
writeFileSync(tampered, JSON.stringify({ servers: "nats://x", fixedOptions: { sandbox: ["read-only"] } }));
chmodSync(tampered, 0o644);
check("and material readable beyond its owner", /readable beyond its owner/.test(refusal(() => readLaunchMaterial(tampered))));

// --- The seat against the scripted app-server.
const dir = mkdtempSync(join(tmpdir(), "codex-fixed-"));
const BIN = join(dir, "fake-codex");
writeFileSync(BIN, `#!/bin/sh\nexec "${process.execPath}" "${fileURLToPath(new URL("./fixed-options-app-server.mjs", import.meta.url))}" "$@"\n`);
chmodSync(BIN, 0o755);
const LOG = join(dir, "fake.log.jsonl");
process.env.FAKE_CODEX_LOG = LOG;
type Entry = { ev: string; method?: string; id?: number; answer?: "result" | "unapplied" | "applied-error"; params?: Record<string, unknown>; turnId?: string };
const journal = (): Entry[] => readFileSync(LOG, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Entry);
const updates = () => journal().filter((e) => e.ev === "recv" && e.method === "thread/settings/update").map((e) => e.params);
const answers = () => journal().filter((e) => e.ev === "answer");
const until = async (f: () => boolean | Promise<boolean>, ms = 5000): Promise<boolean> => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 25))) if (await f()) return true;
  return f();
};
const commandCtx = (args: Record<string, unknown>) => ({
  request: { args }, principal: { owner: "owner", actor: "codex" },
  caller: { owner: "owner", actor: "operator", uid: "fixed-options" },
}) as never;
const runCommand = async (lane: CommandLane, args: string) => {
  const command = lane.handlers.find((handler) => handler.command === "command")!;
  const state = lane.handlers.find((handler) => handler.command === "command-state")!;
  const { id } = await command.handler(commandCtx({ target: "command", name: "permissions", args })) as { id: string };
  await lane.dispatchNext();
  return (await state.handler(commandCtx({ id })) as { state: { kind: string; code?: string; message?: string } }).state;
};
const ASKING = { approvalPolicy: "untrusted", sandbox: "read-only" };
const DEFAULTS = { approvalPolicy: "never", sandbox: "workspace-write" };

/** A seat's driver with its guard, as host.ts wires them, on a thread that starts asking. */
async function seat(policy: FixedPolicy, threadSettings: Readonly<Record<string, unknown>> = ASKING) {
  rmSync(LOG, { force: true });
  const logs: string[] = [];
  const driver = new AppServerDriver({ cwd: dir, codexHome: dir, configOverrides: [], bin: BIN, threadSettings, log: (m) => logs.push(m) });
  driver.startGuard = (s) => startRefusal(policy, s);
  guardWidening(driver, policy, (m) => logs.push(m));
  return { driver, logs, options: codexOptionDispatcher(() => driver, policy) };
}
const opt = async (d: ReturnType<typeof codexOptionDispatcher>, id: string) => {
  const read = await d.options!();
  return read.supported ? read.options.find((o) => o.id === id) : undefined;
};
const refusedWrite = async (d: ReturnType<typeof codexOptionDispatcher>, id: string, value: string): Promise<string> =>
  d.setOption!(id, value).then(() => "", (e: unknown) => (e instanceof OptionRefused ? `${e.code}: ${e.message}` : `other: ${(e as Error).message}`));
const permissionSurface = async (policy: FixedPolicy, threadSettings: Readonly<Record<string, unknown>> = ASKING) => {
  const { driver, options } = await seat(policy, threadSettings);
  try {
    await driver.start();
    const commands = await codexCommands(() => driver, undefined, undefined, policy).list();
    const read = await options.options!();
    const widening = read.supported ? read.options.filter((o) => o.id === "approval-policy" || o.id === "sandbox") : [];
    return { commands, widening };
  } finally {
    await driver.stop();
  }
};
const commandNamed = (surface: Awaited<ReturnType<typeof permissionSurface>>, name: string) => surface.commands.some((entry) => entry.name === name);
const optionNamed = (surface: Awaited<ReturnType<typeof permissionSurface>>, id: string) => surface.widening.find((option) => option.id === id);
const choiceValues = (option: ReturnType<typeof optionNamed>) => option?.type === "select" ? option.choices.map((choice) => choice.value) : undefined;
const listingAgrees = (surface: Awaited<ReturnType<typeof permissionSurface>>) =>
  commandNamed(surface, "permissions") === surface.widening.some((option) => option.locked === undefined);

// The driver's stop waits on unref'd timers; hold the loop open so a slow child exit is waited for.
const keepAlive = setInterval(() => {}, 1000);
try {
  // set-option, within and outside the set.
  {
    const { driver, options } = await seat({ fixed: { "approval-policy": ["untrusted", "on-request"] } });
    try {
      await driver.start();
      const approvals = await opt(options, "approval-policy");
      check("approvals lists only what the launch allows, and is writable",
        approvals?.value === "untrusted" && approvals.locked === undefined && isDeepStrictEqual(approvals.choices?.map((c) => c.value), ["untrusted", "on-request"]), approvals);
      const sandbox = await opt(options, "sandbox");
      check("the sandbox, which the launch did not name, is listed locked with only its current value",
        sandbox?.value === "read-only" && typeof sandbox.locked === "string" && isDeepStrictEqual(sandbox.choices?.map((c) => c.value), ["read-only"]), sandbox);
      const before = updates().length;
      await options.setOption!("approval-policy", "on-request");
      check("a value the launch allows is written to Codex with thread/settings/update", isDeepStrictEqual(updates().slice(before), [{ threadId: "t_fixed", approvalPolicy: "on-request" }]), updates().slice(before));
      check("and Codex's report shows it", await until(() => driver.threadSettings?.approvalPolicy === "on-request"), driver.threadSettings);
      const sent = updates().length;
      const wider = await refusedWrite(options, "approval-policy", "never");
      const sandboxWider = await refusedWrite(options, "sandbox", "danger-full-access");
      const unknownValue = await refusedWrite(options, "sandbox", "everything");
      check("a value outside the set is refused failed-precondition, naming what the launch allows", /^failed-precondition: .*allows only untrusted, on-request/.test(wider), wider);
      check("any value of a setting the launch did not name is refused failed-precondition", /^failed-precondition: .*did not name this setting/.test(sandboxWider), sandboxWider);
      check("a value Codex does not have is bad-request", unknownValue.startsWith("bad-request"), unknownValue);
      check("none of them reached Codex", updates().length === sent, updates().slice(sent));
    } finally {
      await driver.stop();
    }
  }
  {
    const policy = { fixed: FIXED } satisfies FixedPolicy;
    const { driver } = await seat(policy);
    try {
      await driver.start();
      const commands = codexCommands(() => driver, undefined, undefined, policy);
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      (commands.options as ReturnType<typeof codexOptionDispatcher>).bindExclusive!(async (fn) => { await held; return fn(); });
      (commands.options as ReturnType<typeof codexOptionDispatcher>).bindTrackedWrite!(async (_id, _value, fn) => {
        await held;
        return fn({ unknown: () => {}, settled: () => {} });
      });
      const before = updates().length;
      const pending = commands.dispatch({ target: "command", name: "permissions", args: "approval-policy on-request" });
      await new Promise((resolve) => setTimeout(resolve, 50));
      check("a native permissions command waits for the shared option lane", updates().length === before, updates().slice(before));
      release();
      await pending;
      check("the shared option lane releases the native permissions write",
        isDeepStrictEqual(updates().slice(before), [{ threadId: "t_fixed", approvalPolicy: "on-request" }]), updates().slice(before));
    } finally { await driver.stop(); }
  }
  {
    const policy = { fixed: { "approval-policy": ["untrusted", "on-request"], sandbox: ["read-only", "workspace-write"] } } satisfies FixedPolicy;
    const { driver } = await seat(policy);
    try {
      await driver.start();
      const commands = codexCommands(() => driver, undefined, undefined, policy);
      const lane = new OptionLane({ runtime: { id: "fixed-options-observation", startedAt: 1 } });
      const detach = lane.attach(commands.options);
      let pending: Promise<unknown> | undefined;
      try {
        writeFileSync(`${LOG}.hold-settings`, "");
        const before = updates().length;
        pending = commands.dispatch({ target: "command", name: "permissions", args: "approval-policy on-request" });
        await until(() => updates().length === before + 1);
        let refusal: unknown;
        try { await commands.dispatch({ target: "command", name: "permissions", args: "approval-policy untrusted" }); }
        catch (error) { refusal = error; }
        check("a reserved or active permissions write blocks another permissions write to the same setting",
          refusal instanceof CommandRefused && refusal.code === "failed-precondition"
          && refusal.message === "an earlier write to this option is not settled yet" && updates().length === before + 1,
          [refusal, updates().slice(before)]);
        rmSync(`${LOG}.hold-settings`, { force: true });
        await pending;
        await commands.dispatch({ target: "command", name: "permissions", args: "approval-policy untrusted" });
        check("a definitive permissions answer releases the same setting",
          updates().length === before + 2 && updates().at(-1)?.approvalPolicy === "untrusted", updates().slice(before));
      } finally {
        rmSync(`${LOG}.hold-settings`, { force: true });
        await pending?.catch(() => {});
        detach();
      }
    } finally { await driver.stop(); }
  }
  {
    const policy = { fixed: { "approval-policy": ["untrusted", "on-request"] } } satisfies FixedPolicy;
    const { driver } = await seat(policy);
    try {
      await driver.start();
      const commands = codexCommands(() => driver, undefined, undefined, policy);
      const lane = new OptionLane({ runtime: { id: "fixed-options-unsettled", startedAt: 1 } });
      const detach = lane.attach(commands.options);
      let pending: Promise<unknown> | undefined;
      try {
        writeFileSync(`${LOG}.hold-settings`, "");
        const before = updates().length;
        pending = commands.dispatch({ target: "command", name: "permissions", args: "approval-policy on-request" });
        void pending.catch(() => {});
        await until(() => updates().length === before + 1);
        const unsettled = await until(async () => {
          const read = await lane.options({ deadlineMs: 30_000, receivedAt: performance.now() });
          return read.ok && read.data.supported
            && read.data.options.find((option) => option.id === "approval-policy")?.unsettled === "on-request";
        }, 12_000);
        const optionRefusal = await lane.setOption("approval-policy", "untrusted", { deadlineMs: 30_000, receivedAt: performance.now() });
        check("an unsettled permissions write blocks set-option with the existing detail",
          unsettled && !optionRefusal.ok && optionRefusal.code === "failed-precondition" && optionRefusal.outcome === "not-executed"
          && isDeepStrictEqual(optionRefusal.detail, { kind: "ai.cotal.agent.option-unsettled", id: "approval-policy", value: "on-request" })
          && updates().length === before + 1, [optionRefusal, updates().slice(before)]);
      } finally {
        rmSync(`${LOG}.hold-settings`, { force: true });
        await pending?.catch(() => {});
        detach();
      }
    } finally { await driver.stop(); }
  }
  {
    const policy = { fixed: { "approval-policy": ["untrusted", "on-request"], sandbox: ["read-only", "workspace-write"] } } satisfies FixedPolicy;
    const { driver } = await seat(policy);
    try {
      await driver.start();
      const commands = codexCommands(() => driver, undefined, undefined, policy);
      const lane = new OptionLane({ runtime: { id: "fixed-options-set-option-first", startedAt: 1 } });
      const detach = lane.attach(commands.options);
      let pending: Promise<unknown> | undefined;
      let sandbox: Promise<unknown> | undefined;
      try {
        writeFileSync(`${LOG}.hold-settings`, "");
        const before = updates().length;
        pending = lane.setOption("approval-policy", "on-request", { deadlineMs: 30_000, receivedAt: performance.now() });
        await until(() => updates().length === before + 1);
        let refusal: unknown;
        try { await commands.dispatch({ target: "command", name: "permissions", args: "approval-policy untrusted" }); }
        catch (error) { refusal = error; }
        check("an active set-option write blocks permissions on the same setting without a second send",
          refusal instanceof CommandRefused && refusal.code === "failed-precondition"
          && refusal.message === "an earlier write to this option is not settled yet"
          && updates().length === before + 1, [refusal, updates().slice(before)]);
        sandbox = commands.dispatch({ target: "command", name: "permissions", args: "sandbox read-only" });
        void sandbox.catch(() => {});
        rmSync(`${LOG}.hold-settings`, { force: true });
        await pending;
        await sandbox;
        check("a set-option write on approvals leaves a permissions write to sandbox free",
          updates().length === before + 2 && isDeepStrictEqual(updates().at(-1)?.sandboxPolicy, { type: "readOnly" }), updates().slice(before));
      } finally {
        rmSync(`${LOG}.hold-settings`, { force: true });
        await pending?.catch(() => {});
        await sandbox?.catch(() => {});
        detach();
      }
    } finally { await driver.stop(); }
  }
  for (const outcome of ["result", "unapplied", "applied-error", "none"] as const) {
    const policy = { fixed: { "approval-policy": ["untrusted", "on-request"] } } satisfies FixedPolicy;
    const { driver } = await seat(policy);
    const lane = new OptionLane({ runtime: { id: `fixed-options-late-${outcome}`, startedAt: 1 } });
    let detach: (() => void) | undefined;
    const holdPath = `${LOG}.hold-settings`;
    try {
      await driver.start();
      const commands = codexCommands(() => driver, undefined, undefined, policy);
      detach = lane.attach(commands.options);
      writeFileSync(holdPath, "");
      const before = updates().length;
      const firstPending = lane.setOption("approval-policy", "on-request", { deadlineMs: 30_000, receivedAt: performance.now() });
      const received = await until(() => updates().length === before + 1);
      const firstId = journal().filter((entry) => entry.ev === "recv" && entry.method === "thread/settings/update" && entry.params?.approvalPolicy === "on-request").at(-1)?.id;
      const first = await firstPending;
      let blocked: unknown;
      try { await commands.dispatch({ target: "command", name: "permissions", args: "approval-policy untrusted" }); }
      catch (error) { blocked = error; }
      check(`a set-option write past its bound blocks one same-setting send before ${outcome}`,
        !first.ok && first.code === "internal" && first.outcome === "unknown"
        && received && firstId !== undefined
        && blocked instanceof CommandRefused && blocked.code === "failed-precondition"
        && blocked.message === "an earlier write to this option is not settled yet"
        && updates().length === before + 1, [first, blocked, updates().slice(before)]);
      if (outcome === "none") {
        const held = await lane.options({ deadlineMs: 30_000, receivedAt: performance.now() });
        const noAnswer = firstId !== undefined && answers().every((entry) => entry.id !== firstId);
        check("a set-option write with no answer stays unsettled and blocks the setting",
          held.ok && held.data.supported && held.data.options.find((option) => option.id === "approval-policy")?.unsettled === "on-request"
          && received && firstId !== undefined && noAnswer && updates().length === before + 1,
          [held, answers(), updates().slice(before)]);
        continue;
      }
      if (outcome === "unapplied") writeFileSync(`${LOG}.refuse-settings`, "");
      if (outcome === "applied-error") writeFileSync(`${LOG}.ambiguous-settings`, "");
      rmSync(holdPath, { force: true });
      const answered = firstId !== undefined && await until(() => answers().some((entry) => entry.id === firstId && entry.answer === outcome));
      if (answered) await driver.listSkills();
      const after = await lane.options({ deadlineMs: 30_000, receivedAt: performance.now() });
      const fresh = await lane.setOption("approval-policy", "untrusted", { deadlineMs: 30_000, receivedAt: performance.now() });
      const approval = after.ok && after.data.supported ? after.data.options.find((option) => option.id === "approval-policy") : undefined;
      const error = outcome === "unapplied" || outcome === "applied-error";
      check(`a set-option late ${outcome} classifies its own answer`, error
        ? received && firstId !== undefined && answered
          && approval?.value === (outcome === "applied-error" ? "on-request" : "untrusted") && approval.unsettled === "on-request"
          && !fresh.ok && fresh.code === "failed-precondition" && fresh.outcome === "not-executed" && updates().length === before + 1
        : after.ok && after.data.supported && received && firstId !== undefined && answered
          && approval?.unsettled === undefined && approval?.value === "on-request"
          && fresh.ok && updates().length === before + 2,
        [after, fresh, answers(), updates().slice(before)]);
      rmSync(`${LOG}.refuse-settings`, { force: true });
      rmSync(`${LOG}.ambiguous-settings`, { force: true });
    } finally {
      rmSync(holdPath, { force: true });
      rmSync(`${LOG}.refuse-settings`, { force: true });
      rmSync(`${LOG}.ambiguous-settings`, { force: true });
      detach?.();
      await driver.stop();
    }
  }
  for (const outcome of ["unapplied", "applied-error"] as const) {
    const policy = { fixed: { "approval-policy": ["untrusted", "on-request"] } } satisfies FixedPolicy;
    const { driver } = await seat(policy);
    const lane = new OptionLane({ runtime: { id: `fixed-options-command-${outcome}`, startedAt: 1 } });
    let detach: (() => void) | undefined;
    try {
      await driver.start();
      const commands = codexCommands(() => driver, undefined, undefined, policy);
      detach = lane.attach(commands.options);
      writeFileSync(outcome === "unapplied" ? `${LOG}.refuse-settings` : `${LOG}.ambiguous-settings`, "");
      const before = updates().length;
      const state = await runCommand(createCommandLane(commands, () => {}), "approval-policy on-request");
      await driver.listSkills();
      const after = await lane.options({ deadlineMs: 30_000, receivedAt: performance.now() });
      const approval = after.ok && after.data.supported ? after.data.options.find((option) => option.id === "approval-policy") : undefined;
      check(`a permissions command answered after ${outcome === "unapplied" ? "no application" : "application"} stays unknown and unsettled`,
        state.kind === "unknown" && state.code === "internal" && updates().length === before + 1
        && approval?.value === (outcome === "applied-error" ? "on-request" : "untrusted")
        && approval.unsettled === "on-request", [state, after, updates().slice(before)]);
    } finally {
      rmSync(`${LOG}.refuse-settings`, { force: true });
      rmSync(`${LOG}.ambiguous-settings`, { force: true });
      detach?.();
      await driver.stop();
    }
  }
  for (const entry of ["set-option", "permissions"] as const) {
    for (const prior of [false, true]) {
      const policy = { fixed: { "approval-policy": ["untrusted", "on-request"] } } satisfies FixedPolicy;
      const { driver } = await seat(policy);
      const lane = new OptionLane({ runtime: { id: `fixed-options-stopped-${entry}-${prior}`, startedAt: 1 } });
      let detach: (() => void) | undefined;
      try {
        await driver.start();
        const commands = codexCommands(() => driver, undefined, undefined, policy);
        detach = lane.attach(commands.options);
        let priorResult: { ok: boolean } | { kind: string } | undefined;
        const beforePrior = updates().length;
        if (prior) {
          if (entry === "set-option") priorResult = await lane.setOption("approval-policy", "on-request", { deadlineMs: 30_000, receivedAt: performance.now() });
          else priorResult = await runCommand(createCommandLane(commands, () => {}), "approval-policy on-request");
        }
        const priorWrites = updates().slice(beforePrior);
        const priorSucceeded = !prior || (priorResult !== undefined && ("ok" in priorResult ? priorResult.ok : priorResult.kind === "started"));
        await driver.stop();
        const beforeAttempt = updates().length;
        const attempted = prior ? "untrusted" : "on-request";
        const stopped = entry === "set-option"
          ? await lane.setOption("approval-policy", attempted, { deadlineMs: 30_000, receivedAt: performance.now() })
          : await runCommand(createCommandLane(commands, () => {}), `approval-policy ${attempted}`);
        const noSend = updates().length === beforeAttempt;
        await driver.start();
        const replay = updates().slice(beforeAttempt);
        await driver.listSkills();
        const read = await lane.options({ deadlineMs: 30_000, receivedAt: performance.now() });
        const approval = read.ok && read.data.supported ? read.data.options.find((option) => option.id === "approval-policy") : undefined;
        const freshValue = prior ? "untrusted" : "on-request";
        const beforeFresh = updates().length;
        const fresh = entry === "set-option"
          ? await lane.setOption("approval-policy", freshValue, { deadlineMs: 30_000, receivedAt: performance.now() })
          : await runCommand(createCommandLane(commands, () => {}), `approval-policy ${freshValue}`);
        const refusedAsExpected = "ok" in stopped
          ? !stopped.ok && stopped.code === "unimplemented" && stopped.outcome === "not-executed"
            && stopped.message === "the harness refused the write: the Codex app-server is not running"
          : stopped.kind === "refused" && stopped.code === "failed-precondition"
            && stopped.message === "the Codex app-server is not running";
        const freshAccepted = "ok" in fresh ? fresh.ok : fresh.kind === "started";
        check(`a ${entry} write while the driver is stopped directly keeps ${prior ? "the prior confirmed choice" : "no refused choice"}`,
          priorSucceeded && isDeepStrictEqual(priorWrites, prior ? [{ threadId: "t_fixed", approvalPolicy: "on-request" }] : [])
          && noSend && refusedAsExpected
          && isDeepStrictEqual(replay, prior ? [{ threadId: "t_fixed", approvalPolicy: "on-request" }] : [])
          && approval?.unsettled === undefined && approval?.value === (prior ? "on-request" : "untrusted")
          && freshAccepted && updates().length === beforeFresh + 1,
          [priorResult, priorWrites, stopped, replay, read, fresh, updates().slice(beforeFresh)]);
      } finally {
        detach?.();
        await driver.stop();
      }
    }
  }
  {
    const policy = { fixed: { "approval-policy": ["untrusted", "on-request"] } } satisfies FixedPolicy;
    const { driver } = await seat(policy);
    const lane = new OptionLane({ runtime: { id: "fixed-options-command-refusals", startedAt: 1 } });
    let detach: (() => void) | undefined;
    try {
      await driver.start();
      const commands = codexCommands(() => driver, undefined, undefined, policy);
      detach = lane.attach(commands.options);
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      let entered!: () => void;
      const active = new Promise<void>((resolve) => { entered = resolve; });
      const blocker = lane.runExclusive(async () => { entered(); await held; });
      await active;
      for (let index = 0; index < OPTION_RECORDS_MAX; index += 1)
        void lane.setOption(`held-${index}`, `value-${index}`, { deadlineMs: 30_000, receivedAt: performance.now() });
      const beforeLimit = updates().length;
      const limitState = await runCommand(createCommandLane(commands, () => {}), "approval-policy on-request");
      check("a taken permissions command refused at the record limit is failed-precondition before a send",
        limitState.kind === "refused" && limitState.code === "failed-precondition"
        && limitState.message === `this agent holds ${OPTION_RECORDS_MAX} writes not yet settled` && updates().length === beforeLimit,
        [limitState, updates().slice(beforeLimit)]);
      release();
      await blocker;
    } finally {
      detach?.();
      await driver.stop();
    }
  }
  {
    const policy = { fixed: { "approval-policy": ["untrusted", "on-request"] } } satisfies FixedPolicy;
    const { driver } = await seat(policy);
    const lane = new OptionLane({ runtime: { id: "fixed-options-command-detach", startedAt: 1 } });
    let detach: (() => void) | undefined;
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    try {
      await driver.start();
      const commands = codexCommands(() => driver, undefined, undefined, policy);
      detach = lane.attach(commands.options);
      let entered!: () => void;
      const active = new Promise<void>((resolve) => { entered = resolve; });
      const blocker = lane.runExclusive(async () => { entered(); await held; });
      await active;
      const commandLane = createCommandLane(commands, () => {});
      const beforeDetach = updates().length;
      const result = runCommand(commandLane, "approval-policy on-request");
      await new Promise<void>((resolve) => setImmediate(resolve));
      detach();
      detach = undefined;
      const detachedState = await result;
      check("a taken permissions command detached while reserved is failed-precondition before a send",
        detachedState.kind === "refused" && detachedState.code === "failed-precondition"
        && detachedState.message === "this agent is stopping" && updates().length === beforeDetach,
        [detachedState, updates().slice(beforeDetach)]);
      release();
      await blocker;
    } finally {
      release();
      detach?.();
      await driver.stop();
    }
  }

  // Command listing follows the same known alternatives as the options it presents.
  {
    const surface = await permissionSurface(launchPolicy({ fixedOptions: { "approval-policy": ["never"], sandbox: ["workspace-write"] } }), DEFAULTS);
    check("one allowed value per setting, equal to the current values, leaves both options locked and lists model but not permissions",
      surface.widening.every((option) => typeof option.locked === "string")
      && commandNamed(surface, "model") && !commandNamed(surface, "permissions") && listingAgrees(surface), surface);
  }
  {
    const surface = await permissionSurface(launchPolicy({ fixedOptions: { "approval-policy": ["never"], sandbox: ["workspace-write", "read-only"] } }), DEFAULTS);
    check("two allowed sandbox values open that option and list permissions",
      optionNamed(surface, "approval-policy")?.locked !== undefined && optionNamed(surface, "sandbox")?.locked === undefined
      && commandNamed(surface, "permissions") && listingAgrees(surface), surface);
  }
  {
    const surface = await permissionSurface(launchPolicy({ fixedOptions: { "approval-policy": ["never"], sandbox: ["workspace-write", "future-sandbox"] } }), DEFAULTS);
    const sandbox = optionNamed(surface, "sandbox");
    check("a current sandbox plus an unsupported token leaves the known sandbox choices locked and does not list permissions",
      sandbox?.locked !== undefined && isDeepStrictEqual(choiceValues(sandbox), ["workspace-write"])
      && !commandNamed(surface, "permissions") && listingAgrees(surface), surface);
  }
  for (const [label, policy] of [["an empty map", launchPolicy({ fixedOptions: {} })], ["no map", launchPolicy({})]] as const) {
    const surface = await permissionSurface(policy, DEFAULTS);
    check(`with ${label}, both options are locked, model remains listed and permissions is absent`,
      surface.widening.every((option) => typeof option.locked === "string")
      && commandNamed(surface, "model") && !commandNamed(surface, "permissions") && listingAgrees(surface), surface);
  }
  {
    const failed = refusal(() => build({ fixedOptions: { sandbox: ["read-only"] } }));
    check("a launch that allows only a sandbox value other than its current default is refused before it can list commands",
      /starts with sandbox workspace-write, which its fixedOptions do not allow \(read-only\)/.test(failed), failed);
  }

  // A seat with no map, or under a model policy, keeps both settings locked.
  for (const [label, policy] of [["no map", { fixed: undefined }], ["a model policy", { fixed: FIXED, policed: "reviewer" }]] as const) {
    const { driver, options } = await seat(policy);
    try {
      await driver.start();
      const both = [await opt(options, "approval-policy"), await opt(options, "sandbox")];
      const writes = [await refusedWrite(options, "approval-policy", "on-request"), await refusedWrite(options, "sandbox", "workspace-write")];
      check(`with ${label}, approvals and sandbox are locked and every write is refused before Codex is asked`,
        both.every((o) => typeof o?.locked === "string") && writes.every((w) => w.startsWith("failed-precondition")) && updates().length === 0, { both, writes, updates: updates() });
      if (label === "a model policy") {
        const commands = codexCommands(() => driver, undefined, undefined, policy);
        const listed = await commands.list();
        check("a model policy does not advertise model or permissions commands, agreeing with its locked options",
          listed.every((entry) => entry.name !== "model" && entry.name !== "permissions")
          && both.every((option) => typeof option?.locked === "string"), { listed, both });
      }
    } finally {
      await driver.stop();
    }
  }
  // The terminal, or any other client, widens: written back, and a turn outside the set interrupted.
  {
    const { driver, logs } = await seat({ fixed: FIXED });
    try {
      await driver.start();
      const before = updates().length;
      await driver.startTurn("TUI-WIDEN then run");
      const back = await until(() => updates().slice(before).some((u) => u?.approvalPolicy === "untrusted") && updates().slice(before).some((u) => isDeepStrictEqual(u?.sandboxPolicy, { type: "readOnly" })));
      check("a wider approval policy and sandbox another client wrote are each written back to the last allowed value", back, updates().slice(before));
      check("and Codex's report is back inside the set", await until(() => driver.threadSettings?.approvalPolicy === "untrusted" && driver.threadSettings.sandbox === "readOnly"), driver.threadSettings);
      const interrupted = await until(() => journal().some((e) => e.ev === "interrupted"));
      check("the turn that started outside the set is interrupted", interrupted, journal().filter((e) => e.ev === "turnRuns" || e.ev === "interrupted"));
      check("the seat says what it detected", logs.some((l) => /set approval-policy to never, which this seat's launch does not allow; setting it back to untrusted/.test(l)) && logs.some((l) => /interrupting it/.test(l)), logs);
      const sent = updates().length;
      await driver.startTurn("an ordinary turn");
      await new Promise((r) => setTimeout(r, 200));
      check("a turn inside the set runs and is not interrupted", journal().filter((e) => e.ev === "interrupted").length === 1 && updates().length === sent, journal().slice(-4));
    } finally {
      await driver.stop();
    }
  }

  // A relaunch: a thread that starts outside the set fails the start; a restart keeps the owner's choice.
  {
    process.env.FAKE_START = JSON.stringify({ approvalPolicy: "never", sandbox: "dangerFullAccess" });
    const { driver } = await seat({ fixed: FIXED });
    let failed = "";
    try {
      await driver.start();
    } catch (e) {
      failed = (e as Error).message;
    } finally {
      await driver.stop();
      delete process.env.FAKE_START;
    }
    check("a thread that starts outside its launch's set fails the start rather than running", /started with approval-policy never, which its launch does not allow/.test(failed), failed);
  }
  {
    const { driver, options } = await seat({ fixed: FIXED });
    try {
      await driver.start();
      await options.setOption!("sandbox", "workspace-write");
      await until(() => driver.threadSettings?.sandbox === "workspaceWrite");
      const before = updates().length;
      const closed = new Promise((r) => driver.once("closed", r));
      writeFileSync(`${LOG}.crash`, "");
      await closed;
      await driver.start();
      const restartWrites = updates().slice(before);
      const firstTurn = journal().findIndex((e, i) => i > 0 && e.ev === "recv" && e.method === "turn/start");
      check("after a restart the owner's allowed sandbox is sent to the new thread before any turn",
        restartWrites.some((u) => isDeepStrictEqual(u?.sandboxPolicy, { type: "workspaceWrite" })) && firstTurn === -1, { restartWrites, firstTurn });
      check("and the restarted thread runs it", await until(() => driver.threadSettings?.sandbox === "workspaceWrite"), driver.threadSettings);
    } finally {
      await driver.stop();
    }
  }
  for (const timing of ["before-bound", "after-bound"] as const) {
    const policy = { fixed: { "approval-policy": ["untrusted", "on-request"] } } satisfies FixedPolicy;
    const { driver } = await seat(policy);
    const lane = new OptionLane({ runtime: { id: `fixed-options-crash-${timing}`, startedAt: 1 } });
    let detach: (() => void) | undefined;
    const holdPath = `${LOG}.hold-settings`;
    try {
      await driver.start();
      detach = lane.attach(codexCommands(() => driver, undefined, undefined, policy).options);
      const priorAt = updates().length;
      const prior = await lane.setOption("approval-policy", "on-request", { deadlineMs: 30_000, receivedAt: performance.now() });
      const priorReceived = updates().length === priorAt + 1 && updates().at(-1)?.approvalPolicy === "on-request";
      writeFileSync(holdPath, "");
      const before = updates().length;
      const firstPending = lane.setOption("approval-policy", "untrusted", { deadlineMs: 30_000, receivedAt: performance.now() });
      const originalReceived = await until(() => updates().length === before + 1);
      const first = timing === "after-bound" ? await firstPending : undefined;
      const closed = new Promise((resolve) => driver.once("closed", resolve));
      writeFileSync(`${LOG}.crash`, "");
      await closed;
      const ended = first ?? await firstPending;
      rmSync(holdPath, { force: true });
      await driver.start("t_fixed");
      await driver.listSkills();
      const restartWrites = updates().slice(before + 1);
      const read = await lane.options({ deadlineMs: 30_000, receivedAt: performance.now() });
      const approval = read.ok && read.data.supported ? read.data.options.find((option) => option.id === "approval-policy") : undefined;
      check(`a permission write lost ${timing === "before-bound" ? "before" : "after"} its bound stays unsettled and is not replayed after restart`,
        prior.ok && priorReceived && originalReceived && !ended.ok && ended.code === "internal" && ended.outcome === "unknown"
        && approval?.unsettled === "untrusted" && restartWrites.every((write) => write?.approvalPolicy === undefined),
        [prior, priorReceived, originalReceived, ended, read, restartWrites]);
    } finally {
      rmSync(holdPath, { force: true });
      detach?.();
      await driver.stop();
    }
  }
  {
    const policy = { fixed: { "approval-policy": ["untrusted", "on-request"] } } satisfies FixedPolicy;
    const { driver } = await seat(policy);
    const lane = new OptionLane({ runtime: { id: "fixed-options-restart-window", startedAt: 1 } });
    let detach: (() => void) | undefined;
    try {
      await driver.start();
      const commands = codexCommands(() => driver, undefined, undefined, policy);
      detach = lane.attach(commands.options);
      writeFileSync(`${LOG}.hold-resume`, "");
      const beforeResume = journal().filter((entry) => entry.ev === "recv" && entry.method === "thread/resume").length;
      const closed = new Promise((resolve) => driver.once("closed", resolve));
      writeFileSync(`${LOG}.crash`, "");
      await closed;
      const restarting = driver.start("t_fixed");
      void restarting.catch(() => {});
      const resumeReceived = await until(() => journal().filter((entry) => entry.ev === "recv" && entry.method === "thread/resume").length === beforeResume + 1);
      const beforeAttempt = updates().length;
      const setOption = await lane.setOption("approval-policy", "on-request", { deadlineMs: 30_000, receivedAt: performance.now() });
      const permissions = await runCommand(createCommandLane(commands, () => {}), "approval-policy on-request");
      const noSend = updates().length === beforeAttempt;
      rmSync(`${LOG}.hold-resume`, { force: true });
      await restarting;
      await driver.listSkills();
      const after = await lane.options({ deadlineMs: 30_000, receivedAt: performance.now() });
      const approval = after.ok && after.data.supported ? after.data.options.find((option) => option.id === "approval-policy") : undefined;
      const fresh = await lane.setOption("approval-policy", "on-request", { deadlineMs: 30_000, receivedAt: performance.now() });
      check("permission writes in a restart window are proved unsent and leave no record",
        resumeReceived && noSend && !setOption.ok && setOption.code === "unimplemented" && setOption.outcome === "not-executed"
        && setOption.message === "the harness refused the write: the Codex thread is not ready"
        && permissions.kind === "refused" && permissions.code === "failed-precondition"
        && permissions.message === "the Codex thread is not ready"
        && approval?.unsettled === undefined && fresh.ok, [setOption, permissions, after, fresh]);
    } finally {
      rmSync(`${LOG}.hold-resume`, { force: true });
      detach?.();
      await driver.stop();
    }
  }
  // Direct helper boundaries only: shipped permission callers are lane-bound and do not reach
  // either an unbound dispatcher or a remembered write made directly on a stopped driver.
  {
    const policy = { fixed: { "approval-policy": ["untrusted", "on-request"] } } satisfies FixedPolicy;
    const { driver } = await seat(policy);
    try {
      await driver.start();
      await driver.writeSettings({ approvalPolicy: "on-request" }, { id: "approval-policy", fields: { approvalPolicy: "on-request" } });
      writeFileSync(`${LOG}.error-settings`, "");
      await driver.writeSettings({ approvalPolicy: "untrusted" }, { id: "approval-policy", fields: { approvalPolicy: "untrusted" } }).catch(() => {});
      const before = driver.hasUnansweredPermissionWrite;
      await driver.stop();
      await driver.writeSettings({ approvalPolicy: "on-request" }, { id: "approval-policy", fields: { approvalPolicy: "on-request" } }).catch(() => {});
      const after = driver.hasUnansweredPermissionWrite;
      const writesBeforeRestart = updates().length;
      await driver.start("t_fixed");
      const replayed = updates().slice(writesBeforeRestart).some((entry) => entry?.approvalPolicy !== undefined);
      check("direct call: an unsent same-setting write preserves the earlier unanswered record",
        before && after && !replayed, { before, after, replayed });
    } finally {
      await driver.stop();
    }
  }
  {
    const policy = { fixed: { "approval-policy": ["untrusted", "on-request"] } } satisfies FixedPolicy;
    const { driver } = await seat(policy);
    try {
      await driver.start();
      const before = updates().length;
      const state = await runCommand(createCommandLane(codexCommands(() => driver, undefined, undefined, policy), () => {}), "approval-policy on-request");
      check("direct call: an unbound permissions command is a definite refusal with no native write",
        state.kind === "refused" && state.code === "failed-precondition" && updates().length === before,
        { state, settingsUpdates: updates().length - before });
    } finally {
      await driver.stop();
    }
  }
} finally {
  clearInterval(keepAlive);
  rmSync(dir, { recursive: true, force: true });
}
finish();
