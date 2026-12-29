/**
 * Shared smoke helper: boot a throwaway JWT-auth nats-server on an OS-assigned free port
 * (see `_free-port.ts`; random ranges intermittently land on Windows reserved port blocks).
 *
 * `isReachable` returns true even against a FOREIGN broker squatting the port, so a naive
 * "wait until reachable" boot can silently attach to someone else's broker — whose trust chain
 * then rejects our creds with a confusing `Authorization Violation` deep in the test. Our
 * nats-server fails fast (EADDRINUSE exits within ~100ms) when the port is taken, so we verify
 * OUR child survived the bind before trusting reachability, and fail loud otherwise.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serverConfig, isReachable, type SpaceAuth, type BrokerAuth, type SpaceAccountAuth } from "@cotal-ai/core";
import { SMOKE_BROKER_TOKEN, teardownOnSignal, killAndAwaitExit } from "@cotal-ai/smoke-kit";
import { pickFreePort } from "./_free-port.js";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface Broker {
  /** PID of this helper's own native broker. */
  pid: number;
  /** `nats://127.0.0.1:<port>` of the booted broker. */
  servers: string;
  /** `http://127.0.0.1:<port>` of the monitoring endpoint — present iff booted with `monitor`. */
  monitorUrl?: string;
  /** Stop and restart the owned broker without removing its JetStream store. */
  interrupt: (during: () => Promise<void>) => Promise<void>;
  /** Stop the broker and clean up its store dir. */
  stop: () => Promise<void>;
}

/** Boot a JWT-auth nats-server for `auth` on an OS-assigned free loopback port.
 *  `monitor: true` also opens the loopback HTTP monitoring endpoint (`/connz` etc.), for smokes
 *  that assert broker-side truth about connections rather than trusting the client's own account. */
export async function bootBroker(auth: SpaceAuth, opts?: { monitor?: boolean }): Promise<Broker> {
  return bootBrokerAccounts(auth, [auth], opts);
}

/** Boot one owned broker with all of its independently signed space accounts. */
export async function bootBrokerAccounts(auth: BrokerAuth, accounts: readonly SpaceAccountAuth[], opts?: { monitor?: boolean; extraAccounts?: { pub: string; jwt: string }[] }): Promise<Broker> {
  const port = await pickFreePort();
  const servers = `nats://127.0.0.1:${port}`;
  const monitorPort = opts?.monitor ? await pickFreePort() : undefined;
  const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
  const conf = serverConfig(auth, accounts, { transport: { kind: "plaintext" }, port, storeDir: join(dir, "js"), extraAccounts: opts?.extraAccounts })
    + (monitorPort !== undefined ? `http: 127.0.0.1:${monitorPort}\n` : "");
  writeFileSync(join(dir, "server.conf"), conf);
  async function boot() {
    const srv = spawn("nats-server", ["-c", join(dir, "server.conf")], { stdio: "ignore" });
    // Own the broker from spawn, including during startup.
    const release = teardownOnSignal(srv, dir);
    for (let i = 0; i < 25; i++) {
      if (srv.exitCode !== null) break;
      if (await isReachable(servers) && srv.exitCode === null) return { srv, release };
      await wait(200);
    }
    await killAndAwaitExit(srv, "SIGKILL");
    rmSync(dir, { recursive: true, force: true });
    release();
    throw new Error(`bootBroker: nats-server did not come up on ${port}`);
  }
  let current = await boot();
  return {
    get pid() { return current.srv.pid!; },
    servers,
    ...(monitorPort !== undefined ? { monitorUrl: `http://127.0.0.1:${monitorPort}` } : {}),
    interrupt: async (during) => {
      await killAndAwaitExit(current.srv);
      try { await during(); } finally {
        current.release();
        current = await boot();
      }
    },
    stop: async () => {
      await killAndAwaitExit(current.srv);
      rmSync(dir, { recursive: true, force: true });
      current.release();
    },
  };
}
