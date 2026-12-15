import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { registry, type Connector } from "@cotal-ai/core";
import { configFromEnv, MeshAgent, launchEnv } from "../../../extensions/connector-core/dist/index.js";
import { Manager } from "../../manager/dist/index.js";
import "../../runtime/src/index.js";

let sequence = 0;

export async function witnessRenewal(): Promise<void> {
  // Use only the identity minted by the fixture connector, not COTAL_* from the runner or runtime.
  const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_")));
  const env = { ...clean, ...JSON.parse(clean.RENEWAL_LAUNCH!) as Record<string, string> };
  const agent = new MeshAgent(configFromEnv(env), env);
  const witness = process.env.RENEWAL_WITNESS!;
  const report = () => {
    writeFileSync(`${witness}.next`, JSON.stringify({ connected: agent.connected, connectionIssue: agent.connectionIssue }));
    renameSync(`${witness}.next`, witness);
  };
  agent.on("error", report);
  agent.on("connection", report);
  await agent.start();
  const timer = setInterval(report, 500);
  const stop = () => { clearInterval(timer); void agent.stop().finally(() => process.exit()); };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

export async function startRenewalManager(o: { home: string; root: string; space: string; servers: string; cli: readonly string[]; exchange: string; caFile: string }) {
  const harness = `renewal-witness-${++sequence}`;
  const witness = join(o.root, "renewal.json");
  const personas = join(o.root, ".cotal", "agents");
  mkdirSync(personas, { recursive: true });
  writeFileSync(join(personas, "renewal_child.md"), `---\nname: renewal_child\nagent: ${harness}\n---\nWatch renewal.\n`);
  const connector: Connector = {
    kind: "connector", name: harness, requires: ["node"],
    buildLaunch(opts) {
      assert(opts.userAuth && opts.lifecycleUid);
      const args = opts.userAuth.bearerCmd.slice(opts.userAuth.bearerCmd.indexOf("agent-bearer") + 1);
      assert.equal(args[0], "--dir");
      return { command: process.execPath, args: [...process.execArgv, process.argv[1]!, "child-renewal"], env: {
        ...launchEnv(), NODE_EXTRA_CA_CERTS: o.caFile, RENEWAL_WITNESS: witness, DO_NOT_TRACK: "1",
        RENEWAL_LAUNCH: JSON.stringify({
          COTAL_HOME: o.home, COTAL_OWNER: opts.userAuth.owner, COTAL_ACTOR: opts.userAuth.actor, COTAL_NAME: opts.name,
          COTAL_SPACE: opts.space, COTAL_SERVERS: opts.servers!, COTAL_LIFECYCLE_UID: opts.lifecycleUid,
          COTAL_SENTINEL_CREDS: opts.userAuth.sentinelCredsPath,
          COTAL_BEARER_CMD: JSON.stringify([...o.cli, "agent-bearer", "--exchange-url", o.exchange, ...args.slice(2)]),
        }),
      } };
    },
  };
  registry.register(connector);
  const manager = new Manager({ space: o.space, servers: o.servers, workspaceRoot: o.root, runtime: "pty" });
  try { await manager.start(); }
  catch (error) { await manager.stop({ withAgents: true }).catch(() => {}); throw error; }
  return {
    async spawn(owner: string, parent: string, uid: string) {
      const result = await manager.startAgent({ name: "renewal_child", events: false }, `${owner}.${parent}`, undefined, { owner, actor: parent, uid });
      assert(result.ok, result.error);
    },
    status(): { connected: boolean; connectionIssue?: string } | undefined {
      if (!existsSync(witness)) return undefined;
      return JSON.parse(readFileSync(witness, "utf8"));
    },
    stop: () => manager.stop({ withAgents: true }),
  };
}
