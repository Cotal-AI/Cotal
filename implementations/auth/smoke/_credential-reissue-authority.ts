import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { mintLifecycleUid } from "@cotal-ai/core";
import { killAndAwaitExit, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { startAuthService } from "../src/index.js";
import { MemoryStore, type HostedAuthAccount } from "./_hosted-auth-fixture.js";

type Start = Pick<HostedAuthAccount, "space" | "accountPublicKey" | "stateDir"> & {
  servers: string;
  identity: MemoryStore["identity"];
  values: [string, string][];
};

type Exchange = { url: string; cap: string };

export async function startReissueAuthority(account: HostedAuthAccount, servers: string) {
  const child = fork(fileURLToPath(import.meta.url), ["serve"], { stdio: ["ignore", "inherit", "inherit", "ipc"] });
  const release = teardownOnSignal(child);
  const close = async () => {
    try {
      if (child.connected) child.disconnect();
      await killAndAwaitExit(child, "SIGTERM");
    } finally {
      release();
    }
  };
  try {
    const { space, accountPublicKey, stateDir, store } = account;
    const start: Start = { space, accountPublicKey, stateDir, servers, identity: store.identity, values: [...store.values] };
    const reply = Promise.race([
      once(child, "message").then(([m]) => m as Exchange),
      once(child, "exit").then(([code]) => { throw new Error(`Authority exited before readiness (${code})`); }),
    ]);
    child.send(start);
    const { url, cap } = await reply;
    assert.ok(child.pid && url && cap, "authority did not report readiness");
    return { pid: child.pid, url, cap, close };
  } catch (error) {
    await close();
    throw error;
  }
}

if (process.argv[2] === "serve") {
  const [start] = await once(process, "message") as [Start];
  const store = new MemoryStore(start.identity);
  for (const [key, value] of start.values) await store.put(key, value);
  const service = await startAuthService({
    context: { accountPublicKey: start.accountPublicKey, lifecycleUid: mintLifecycleUid() },
    space: start.space, servers: start.servers, stateDir: start.stateDir, store, storeIdentity: store.identity,
  });
  const done = new Promise<void>(resolve => {
    process.once("disconnect", resolve);
    process.once("SIGTERM", resolve);
  });
  process.send!({ url: service.url, cap: service.cap });
  await done;
  await service.close();
}
