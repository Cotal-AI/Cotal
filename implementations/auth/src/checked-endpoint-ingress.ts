import { setTimeout as delay } from "node:timers/promises";
import type { JetStreamManager } from "@nats-io/jetstream";
import type { Msg, NatsConnection } from "@nats-io/transport-node";
import {
  assertLifecycleToken, checkedEndpointUnavailable, checkedOutcomeUnknown, CHECKED_ENDPOINT_INGRESS, deriveReplySubject, epClassQueueGroup,
  ContractInvalidError, EP_ERROR_CODES, EpEnvelopeError, isAccountNkey, parseCheckedEndpointRequest, requestAccountBrokerFault, requestClassCommandSubjects,
  type EndpointReply, type StatedPublisherConnection,
} from "@cotal-ai/core";
import { checkedEndpointRefused, checkedPublisher, type checkedEndpointCallerAuthority } from "./checked-endpoint-caller.js";
import type { checkedEndpointAuthority } from "./checked-endpoint-authority.js";

export interface CheckedEndpointIngressOptions {
  requestAccount: string;
  instanceId: string;
  epoch: number;
  open(): Promise<{ requests: NatsConnection; replies: NatsConnection; claims: JetStreamManager }>;
  serverIdFor(publisher: StatedPublisherConnection): Promise<string | undefined>;
  claimHistory: { bucket: string; created: string };
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
export const MAX_CHECKED_ENDPOINT_PENDING = 32;
const MAX_PER_CALLER = 4;
const MAX_PER_OWNER = 16;
const REFUSAL_FLOOR_MS = 60;

export async function serveCheckedEndpointIngress(space: string, account: string, config: CheckedEndpointIngressOptions,
  callers: ReturnType<typeof checkedEndpointCallerAuthority>, authority: ReturnType<typeof checkedEndpointAuthority>,
  transport: Awaited<ReturnType<CheckedEndpointIngressOptions["open"]>>, log: (line: string) => void) {
  if (!isAccountNkey(config.requestAccount) || config.requestAccount === account) throw new Error("Checked ingress requires a separate request account.");
  const instanceId = assertLifecycleToken(config.instanceId, "checked ingress instance");
  const epoch = config.epoch;
  if (!Number.isSafeInteger(epoch) || epoch < 0) throw new Error("Invalid checked ingress epoch.");
  const { requests, replies } = transport;
  const pending = new Set<Promise<void>>();
  const byCaller = new Map<string, number>(), byOwner = new Map<string, number>();
  let bound = false, fault: unknown;
  const ready = () => bound && !fault && !requests.isClosed() && !replies.isClosed() && !requestAccountBrokerFault(requests.info?.version);

  type Attributed = NonNullable<ReturnType<typeof checkedPublisher>>;
  type Request = ReturnType<typeof parseCheckedEndpointRequest>;
  function publish(attributed: Attributed, request: Request, reply: EndpointReply): void {
    const subject = deriveReplySubject(space, attributed.parsed, { instanceId, epoch });
    const bytes = encoder.encode(JSON.stringify(reply));
    if (bytes.length <= (replies.info?.max_payload ?? 0)) replies.publish(subject, bytes);
    else {
      const error = request.op === "invoke" ? checkedOutcomeUnknown(request.id) : checkedEndpointUnavailable();
      replies.publish(subject, encoder.encode(JSON.stringify({ v: 1, id: request.id, ok: false, error: error.toEpError() })));
    }
  }

  async function handle(arrived: number, attributed: Attributed, request: Request) {
    let reply: EndpointReply;
    try {
      if (!ready()) throw checkedEndpointUnavailable();
      reply = await authority.handle(await callers.bind(attributed), request);
    } catch (error) {
      let failure: EpEnvelopeError;
      if (error instanceof EpEnvelopeError && (error.outcome !== undefined || error.code === "permission-denied")) failure = error;
      else {
        const code = error instanceof ContractInvalidError ? "contract-invalid"
          : error instanceof EpEnvelopeError ? EP_ERROR_CODES.find(known => known === error.code) ?? "internal" : "internal";
        log(`checked-endpoint-ingress.handle code=${code}`);
        failure = checkedEndpointUnavailable();
      }
      if (failure.code === "permission-denied" || failure.code === "not-found") failure = checkedEndpointRefused();
      if (failure.code === "not-found") {
        const remaining = REFUSAL_FLOOR_MS - (performance.now() - arrived);
        if (remaining > 0) await delay(remaining);
      }
      reply = { v: 1, id: request.id, ok: false, error: failure.toEpError() };
    }
    publish(attributed, request, reply);
  }

  function accept(msg: Msg): void {
    const arrived = performance.now();
    let attributed: Attributed | undefined;
    let request: Request;
    try {
      attributed = checkedPublisher(space, account, msg);
      if (!attributed) return;
      request = parseCheckedEndpointRequest(JSON.parse(decoder.decode(msg.data)));
    } catch { return; }
    const principal = attributed.publisher.principal;
    const owner = attributed.caller.owner;
    const count = byCaller.get(principal) ?? 0;
    const ownerCount = byOwner.get(owner) ?? 0;
    if (count >= MAX_PER_CALLER || ownerCount >= MAX_PER_OWNER || pending.size >= MAX_CHECKED_ENDPOINT_PENDING) {
      try { publish(attributed, request, { v: 1, id: request.id, ok: false, error: checkedEndpointUnavailable().toEpError() }); }
      catch { /* The reply connection has already ended. */ }
      return;
    }
    byCaller.set(principal, count + 1);
    byOwner.set(owner, ownerCount + 1);
    const task = handle(arrived, attributed, request).catch(() => undefined);
    pending.add(task);
    void task.finally(() => {
      pending.delete(task);
      release(byCaller, principal);
      release(byOwner, owner);
    });
  }

  try {
    const brokerFault = requestAccountBrokerFault(requests.info?.version);
    if (requests === replies || brokerFault) throw new Error(brokerFault ?? "Checked ingress requires separate request and reply connections.");
    const [legacy, issued] = requestClassCommandSubjects(space, CHECKED_ENDPOINT_INGRESS);
    if (!legacy || !issued) throw new Error("Checked ingress requires its issued-only request row.");
    requests.subscribe(issued, { queue: epClassQueueGroup(CHECKED_ENDPOINT_INGRESS.endpoint), callback: (error, msg) => {
      if (error) { fault = error; return; }
      if (bound) accept(msg);
    } });
    await requests.flush();
    if (fault) throw fault;
    bound = true;
  } catch (error) {
    await Promise.allSettled([requests.close(), replies.close()]);
    throw error;
  }
  return { ready, async close() {
    bound = false;
    authority.close();
    await Promise.allSettled([requests.close(), replies.close(), ...pending]);
  } };
}

function release(counts: Map<string, number>, key: string): void {
  const remaining = (counts.get(key) ?? 1) - 1;
  if (remaining === 0) counts.delete(key);
  else counts.set(key, remaining);
}
