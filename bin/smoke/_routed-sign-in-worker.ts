import assert from "node:assert/strict";
import { createDiskFullState } from "../daemon/disk-state.js";
import type { ServeOptions, ServerCounters } from "../daemon/server.js";
import type { ServiceConnections } from "../daemon/service.js";
import { createDaemonWorker } from "../daemon/worker.js";
import { receiveRequestFrame, routeRequests } from "../daemon/worker-owner.js";
import { dispatchRequest, workerRequestDisconnects } from "../daemon/worker-process.js";
import { DAEMON_OWNER_PROTOCOLS, type OwnerToWorker, type WorkerToOwner } from "../daemon/worker-protocol.js";

/** Use the real owner routing and worker dispatch, replacing only the transport between them. */
export async function routedSignInWorker(opts: ServeOptions, home: string, services: ServiceConnections, notify: () => void,
  version = DAEMON_OWNER_PROTOCOLS.at(-1)!, observe: (message: OwnerToWorker) => void = () => {}) {
  const counters: ServerCounters = {
    accepted: 0, peerRejected: 0, framesDecoded: 0, requestsRefused: 0, statusAnswered: 0, spacesAnswered: 0,
    loginsStarted: 0, loginsRefused: 0, cancelsAnswered: 0, connectChecksAnswered: 0, registersAnswered: 0,
    serviceAnswered: 0, socketsRecovered: 0, connectionsResumed: 0,
  };
  const worker = await createDaemonWorker(DAEMON_OWNER_PROTOCOLS, {
    opts, machineHome: home, services, counters, diskFull: createDiskFullState(notify), notifyStatusWatchers: notify,
  });
  type Peer = NonNullable<ReturnType<Parameters<typeof routeRequests>[0]["active"]>>;
  const receive = (message: WorkerToOwner) => {
    assert.ok("id" in message);
    receiveRequestFrame(peer, message, status => status);
  };
  const disconnects = workerRequestDisconnects();
  const peer = {
    version, pending: new Map(),
    channel: { send(frame: object) {
      const message = frame as OwnerToWorker;
      observe(message);
      if (message.kind === "request-disconnected") {
        disconnects.receive(message.id);
        return true;
      }
      assert.equal(message.kind, "request");
      dispatchRequest(worker, message, receive, () => receive({ kind: "request-settled", version, id: message.id }), undefined, disconnects);
      return true;
    } },
  } as Peer;
  const handle = routeRequests({ active: () => peer, fenced: () => false, ready: () => true, retiring: new Set(), services, status: worker.status });
  return { ...worker, handle };
}
