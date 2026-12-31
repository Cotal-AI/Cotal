// One manager process for supervise-manager-crash.smoke.ts and supervise-crash-late-join.smoke.ts:
// it starts the manager, prints REPRO_MANAGER, and waits to be SIGKILLed, which is the crash the suite
// grades. The suite spawns the seat over the manager's own spawn command, so the suite is the seat's
// spawner. REPRO_READINESS_MS sets the stub connector's readiness timeout, and REPRO_JOIN_DELAY_ONCE
// with REPRO_JOIN_DELAY_MS delays one seat's join (see _join-delay.mjs).
import { dirname, join } from "node:path";
import { appendFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Manager } from "../src/manager.js";
import { childlessRuntime } from "./_childless-runtime.js";
import type { Runtime } from "@cotal-ai/core";
import { evictDeniedPrincipalWithCreds, registry, type Connector, type EvictionResult, type LaunchOpts, type LaunchSpec } from "@cotal-ai/core";

const root = process.env.REPRO_ROOT!;
const space = process.env.REPRO_SPACE!;
const servers = process.env.REPRO_SERVERS!;
const here = dirname(fileURLToPath(import.meta.url));
const stub = join(here, "e2e-stub.mjs");
const envFor = (o: LaunchOpts): Record<string, string> => ({ COTAL_SPACE: o.space, COTAL_SERVERS: String(o.servers ?? servers), COTAL_CREDS: String(o.creds), COTAL_ID: String(o.id), COTAL_NAME: o.name, COTAL_LIFECYCLE_UID: String(o.lifecycleUid), PATH: process.env.PATH ?? "" });
const readinessTimeoutMs = process.env.REPRO_READINESS_MS ? Number(process.env.REPRO_READINESS_MS) : undefined;
const delayOnce = process.env.REPRO_JOIN_DELAY_ONCE;
const delay: { args: string[]; env: Record<string, string> } = delayOnce
  ? { args: ["--import", pathToFileURL(join(here, "_join-delay.mjs")).href], env: { REPRO_JOIN_DELAY_ONCE: delayOnce, REPRO_JOIN_DELAY_MS: process.env.REPRO_JOIN_DELAY_MS ?? "0" } }
  : { args: [], env: {} };
// The space rides argv so the suite can find every seat it started by its command line.
registry.register({
  kind: "connector", name: "supervise-crash-stub", requires: ["node"], supportsAskPermissions: true,
  ...(readinessTimeoutMs !== undefined ? { readinessTimeoutMs } : {}),
  buildLaunch: (o): LaunchSpec => {
    appendFileSync(join(root, "payload-launches.jsonl"), `${JSON.stringify({ name: o.name, eventPayloads: o.eventPayloads, askPermissions: o.askPermissions, skills: o.skills?.view.skills.map((skill) => skill.name) })}\n`);
    return { command: process.execPath, args: [...delay.args, stub, space], env: { ...envFor(o), ...delay.env } };
  },
} as Connector);
const manager = new Manager({ space, servers, runtime: "pty", workspaceRoot: root, consolePort: 0 });
// Only this fixed stub runs here. Its durable birth record is enough because it spawns no tools;
// stock PTY and arbitrary connectors do not have this fixture's closure guarantee.
childlessRuntime((manager as unknown as { runtime: Runtime }).runtime, join(root, "childless-runtime"),
  (spec) => spec.command === process.execPath && JSON.stringify(spec.args) === JSON.stringify([...delay.args, stub, space]));
(manager as unknown as { staticLifecycleEvict?: (principal: string) => Promise<EvictionResult> }).staticLifecycleEvict =
  (principal) => evictDeniedPrincipalWithCreds({
    servers, tls: false,
    observerCreds: process.env.REPRO_OBSERVER_CREDS!,
    evictorCreds: process.env.REPRO_EVICTOR_CREDS!,
    accountId: process.env.REPRO_ACCOUNT_ID!,
    principal,
    options: { maxVerifyRounds: 12 },
  });
await manager.start();
const managerInstanceId = (manager as unknown as { managerInstanceId: string }).managerInstanceId;
process.stdout.write(`REPRO_MANAGER ${JSON.stringify({ managerPid: process.pid, managerInstanceId })}\n`);
await new Promise<void>(() => {});
