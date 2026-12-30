/** Trial, not for merge: what the broker counts for one role's queue. As a program: look.ts <mesh folder> <space> <role>. */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { idFromCreds, mintCreds, newIdentity, taskDurable, taskStream, type SpaceAuth } from "@cotal-ai/core";
import { authDir, loadSpaceAuth } from "@cotal-ai/workspace";

const need = createRequire(resolve("packages/core/package.json")), load = (name: string) => import(pathToFileURL(need.resolve(name)).href);
export async function queueLook(auth: SpaceAuth, space: string, servers: string): Promise<(role: string) => Promise<unknown>> {
  const { connect, credsAuthenticator } = await load("@nats-io/transport-node"), { jetstreamManager } = await load("@nats-io/jetstream");
  const creds = await mintCreds(auth, newIdentity(), "provisioner");
  const nc = await connect({ servers, authenticator: credsAuthenticator(new TextEncoder().encode(creds)), inboxPrefix: `_INBOX_${idFromCreds(creds)}` });
  const manager = await jetstreamManager(nc, { checkAPI: false });
  return async (role: string) => {
    const info = await manager.consumers.info(taskStream(space), taskDurable(role));
    return { waiting: info.num_pending, handedOutUnacked: info.num_ack_pending, handedOutAgain: info.num_redelivered, handedOutInAll: info.delivered.consumer_seq, ackWaitSeconds: Number(info.config.ack_wait) / 1e9 };
  };
}
if (process.argv[1]?.endsWith("probe-look.ts") && process.argv.length === 5) {
  const [folder, space, role] = process.argv.slice(2) as [string, string, string], meshes = join(homedir(), ".cotal", "meshes");
  const found = (existsSync(meshes) ? readdirSync(meshes) : []).map((file) => { try { return readFileSync(join(meshes, file), "utf8"); } catch { return ""; } }).find((text) => text.includes(space));
  const servers = /(?:nats|tls):\/\/[^"\s]+/.exec(found ?? "")?.[0], auth = loadSpaceAuth(authDir(folder), space);
  if (!servers || !auth) { console.log(JSON.stringify({ error: `no ${servers ? "auth" : "address"}` })); process.exit(0); }
  console.log(JSON.stringify(await (await queueLook(auth, space, servers))(role).catch((error: unknown) => ({ error: String(error) })))); process.exit(0);
}
