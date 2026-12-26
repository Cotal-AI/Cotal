import { type ChildProcess, fork } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { daemonPathsFor } from "../daemon/endpoint.js";
import { watchDaemonGeneration } from "../daemon/generation.js";
import { holdLifetime } from "../daemon/lifetime.js";
import type { DaemonResponse, DaemonStatus } from "../daemon/protocol.js";
import { workerCalls, workerChannel } from "../daemon/worker-channel.js";
import { receiveRequestFrame, routeRequests } from "../daemon/worker-owner.js";
import { serveWorkerProcess } from "../daemon/worker-process.js";
import { DAEMON_WORKER_PROTOCOLS, workerSocketPath } from "../daemon/worker-protocol.js";

type Routing = Parameters<typeof routeRequests>[0];
type Peer = NonNullable<ReturnType<Routing["active"]>>;
const file = fileURLToPath(import.meta.url);

/** The Linux service's worker process under a stand-in owner, with the version watch the service runs. */
export async function accountWorker(home: string, runtime: string) {
  const paths = daemonPathsFor(home, { XDG_RUNTIME_DIR: runtime });
  for (const dir of [join(home, "daemon"), dirname(paths.socket)]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lock = holdLifetime(paths.lock);
  let calls: ReturnType<typeof workerCalls>, status: DaemonStatus | undefined, child: ChildProcess, peer: Peer, looks = 0;
  const version = Math.max(...DAEMON_WORKER_PROTOCOLS);
  await new Promise<void>((resolve, reject) => {
    const server = createServer(socket => {
      const channel = workerChannel(socket, message => {
        if (message.kind === "hello") {
          calls = workerCalls(channel.send, version);
          peer = { version, pending: new Map(), channel, calls } as unknown as Peer;
          channel.send({ kind: "welcome", version, services: [] });
        } else if (message.kind === "status") status = message.status as DaemonStatus;
        else if (message.kind === "call" || message.kind === "return") calls.receive(message, method => {
          if (method === "initialized") resolve();
          return method === "owned" ? true : undefined;
        });
        else if ("id" in message) receiveRequestFrame(peer, message as unknown as Parameters<typeof receiveRequestFrame>[1], answer => answer);
      }, () => server.close());
      channel.send({ kind: "offer", protocols: DAEMON_WORKER_PROTOCOLS });
    }).listen(workerSocketPath(paths.socket), () => {
      chmodSync(workerSocketPath(paths.socket), 0o600);
      child = fork(file, ["--account-worker", home, runtime], { execArgv: ["--import", "tsx"], env: { ...process.env, INVOCATION_ID: "fixture" }, stdio: ["ignore", "ignore", "inherit", "ipc"] });
      child.on("message", () => { looks++; });
      child.once("exit", code => reject(new Error(`the worker process ended with ${code}`)));
    });
  });
  await calls!.call("activate", ["fixture"]);
  const route = routeRequests({ active: () => peer, fenced: () => false, ready: () => true, retiring: new Set(), services: {} as Routing["services"],
    status: () => { throw new Error("a serving worker answers the status itself"); } });
  return {
    /** The last status the worker sent. */
    sent: () => status,
    /** How often the worker looked for a new version. Each look sends the status. */
    looks: () => looks,
    ended: () => child.exitCode !== null || child.signalCode !== null,
    /** A person's status request, through the owner's own routing. */
    status: () => new Promise<DaemonResponse>(resolve => {
      void route({ v: 1, id: "status", op: "status" }, { write: async (reply: DaemonResponse) => { resolve(reply); }, replyTask: () => {} } as unknown as Parameters<typeof route>[1]);
    }),
    close() { child.kill(); lock.release(); },
  };
}

if (process.argv[1] === file && process.argv[2] === "--account-worker") {
  const [home, runtime] = process.argv.slice(3) as [string, string];
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
  await serveWorkerProcess({ paths: daemonPathsFor(home, { XDG_RUNTIME_DIR: runtime }), sessionDir: home, version, log: () => {} }, home,
    { unit: "cotal-daemon-worker-a-b.service", version, nonce: "0".repeat(64) }, {
      start(worker) { watchDaemonGeneration(version, async () => {}, () => {}, (next, reason, meta) => { process.send?.("look"); worker.generationPending(next, reason, meta); }); },
      pause: async () => {},
    });
}
