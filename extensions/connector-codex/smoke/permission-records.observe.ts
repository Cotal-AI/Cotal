/** Print-only observations for direct permission writes and an unbound permissions command.
 * Run: pnpm exec tsx extensions/connector-codex/smoke/permission-records.observe.ts */
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createCommandLane, type CommandLane } from "../../connector-core/dist/agent-commands.js";
import { AppServerDriver } from "../src/app-server.js";
import { codexCommands } from "../src/commands.js";

const dir = mkdtempSync(join(tmpdir(), "codex-permission-observe-"));
const bin = join(dir, "fake-codex");
const log = join(dir, "fake.log.jsonl");
writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${fileURLToPath(new URL("./fixed-options-app-server.mjs", import.meta.url))}" "$@"\n`);
chmodSync(bin, 0o700);
process.env.FAKE_CODEX_LOG = log;
const entries = () => readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { ev: string; method?: string; params?: Record<string, unknown> });
const updates = () => entries().filter((entry) => entry.ev === "recv" && entry.method === "thread/settings/update");
const context = (args: Record<string, unknown>) => ({ request: { args }, principal: { owner: "owner", actor: "codex" }, caller: { owner: "owner", actor: "operator", uid: "observe" } }) as never;
async function commandState(lane: CommandLane, args: string) {
  const command = lane.handlers.find((handler) => handler.command === "command")!;
  const state = lane.handlers.find((handler) => handler.command === "command-state")!;
  const { id } = await command.handler(context({ target: "command", name: "permissions", args })) as { id: string };
  await lane.dispatchNext();
  return (await state.handler(context({ id })) as { state: { kind: string; code?: string } }).state;
}

try {
  {
    rmSync(log, { force: true });
    const driver = new AppServerDriver({ cwd: dir, codexHome: dir, configOverrides: [], bin, threadSettings: { approvalPolicy: "untrusted", sandbox: "read-only" }, log: () => {} });
    await driver.start();
    await driver.writeSettings({ approvalPolicy: "on-request" }, { id: "approval-policy", fields: { approvalPolicy: "on-request" } });
    writeFileSync(`${log}.error-settings`, "");
    await driver.writeSettings({ approvalPolicy: "untrusted" }, { id: "approval-policy", fields: { approvalPolicy: "untrusted" } }).catch(() => {});
    const before = driver.hasUnansweredPermissionWrite;
    await driver.stop();
    await driver.writeSettings({ approvalPolicy: "on-request" }, { id: "approval-policy", fields: { approvalPolicy: "on-request" } }).catch(() => {});
    const after = driver.hasUnansweredPermissionWrite;
    const writesBeforeRestart = updates().length;
    await driver.start("t_fixed");
    const replayed = updates().slice(writesBeforeRestart).some((entry) => entry.params?.approvalPolicy !== undefined);
    console.log(`OBS F4 ${JSON.stringify({ before, after, replayed })}`);
    await driver.stop();
  }
  {
    rmSync(log, { force: true });
    const driver = new AppServerDriver({ cwd: dir, codexHome: dir, configOverrides: [], bin, threadSettings: { approvalPolicy: "untrusted", sandbox: "read-only" }, log: () => {} });
    await driver.start();
    const before = updates().length;
    const lane = createCommandLane(codexCommands(() => driver, undefined, undefined, { fixed: { "approval-policy": ["untrusted", "on-request"] } }), () => {});
    const state = await commandState(lane, "approval-policy on-request");
    console.log(`OBS F5 ${JSON.stringify({ kind: state.kind, code: state.code ?? "none", settingsUpdates: updates().length - before })}`);
    await driver.stop();
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
