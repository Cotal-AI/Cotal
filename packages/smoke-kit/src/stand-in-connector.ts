import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export interface StandInConnector {
  /** The registry name the connector registers under, which `spawn --harness` selects. */
  harness: string;
  /** The npm name and version of the one-file package `cotal ext add <dir>` registers. */
  packageName: string;
  version: string;
  /** Absolute path of the built `@cotal-ai/core` entry the seat's client code imports. */
  coreEntry: string;
  /** What the seat's launch carries from the host: its PATH and HOME. */
  env: { PATH: string; HOME: string };
  /** The line the seat prints once a second, so a terminal attached to it sees it alive. */
  marker?: string;
  /** Source text run once in the seat after its endpoint has started; `e` is its environment. */
  afterStart?: string;
}

/**
 * Write a model-free stand-in connector into `dir` and return `dir`, for `cotal ext add`.
 *
 * The seat it launches is a Node process that joins the space as a worker through the same local
 * bearer exchange a hosted seat uses, registers presence, and prints a marker line every second. It
 * runs no model, signs in to no vendor and holds no credential of its own.
 */
export function writeStandInConnector(dir: string, spec: StandInConnector): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const marker = spec.marker ?? "stand-in-seat-ready";
  writeFileSync(join(dir, "package.json"), JSON.stringify({
    name: spec.packageName, version: spec.version, type: "module", main: "index.js", peerDependencies: { "@cotal-ai/core": "*" },
  }));
  const core = pathToFileURL(spec.coreEntry).href;
  const seat = join(dir, "seat.mjs");
  writeFileSync(seat, `import { CotalEndpoint } from ${JSON.stringify(core)};
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
const e = process.env;
const command = JSON.parse(e.COTAL_BEARER_CMD);
const bearer = () => new Promise((resolve, reject) => execFile(command[0], command.slice(1), (error, stdout) => error ? reject(new Error('stand-in bearer exchange failed')) : resolve(stdout.trim())));
const endpoint = new CotalEndpoint({ space: e.COTAL_SPACE, servers: e.COTAL_SERVERS, bearer,
  sentinelCreds: readFileSync(e.COTAL_SENTINEL_CREDS, 'utf8'), lifecycleUid: e.COTAL_LIFECYCLE_UID,
  card: { owner: e.COTAL_OWNER, actor: e.COTAL_ACTOR, name: e.COTAL_NAME, role: 'worker', kind: 'agent' },
  channels: [], consume: false, registerPresence: true });
endpoint.on('error', () => console.error('stand-in endpoint error'));
await endpoint.start();
${spec.afterStart ?? ""}
const heartbeat = () => console.log(${JSON.stringify(marker)} + ':' + Date.now());
heartbeat();
setInterval(heartbeat, 1000);
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => endpoint.stop().finally(() => process.exit(0)));
`);
  writeFileSync(join(dir, "index.js"), `import { registry } from '@cotal-ai/core';
registry.register({ kind: 'connector', name: ${JSON.stringify(spec.harness)}, requires: ['node'],
  listModels: () => ({ source: 'stand-in', models: [{ id: 'stand-in-model' }] }),
  buildLaunch: o => ({ command: ${JSON.stringify(process.execPath)}, args: [${JSON.stringify(seat)}], env: {
    PATH: ${JSON.stringify(spec.env.PATH)}, HOME: ${JSON.stringify(spec.env.HOME)}, DO_NOT_TRACK: '1', COTAL_TELEMETRY: 'off',
    COTAL_SPACE: o.space, COTAL_SERVERS: String(o.servers), COTAL_OWNER: o.userAuth.owner, COTAL_ACTOR: o.userAuth.actor,
    COTAL_SENTINEL_CREDS: o.userAuth.sentinelCredsPath, COTAL_BEARER_CMD: JSON.stringify(o.userAuth.bearerCmd),
    COTAL_NAME: o.name, COTAL_LIFECYCLE_UID: String(o.lifecycleUid), COTAL_WORKSPACE_ROOT: String(o.workspaceRoot ?? ''),
  } }),
});
`);
  return dir;
}
