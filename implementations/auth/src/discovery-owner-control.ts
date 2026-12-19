import { assertIdToken, contractDigest } from "@cotal-ai/core";
import { parseTagOwner } from "./tag-store-records.js";

type Scope = Readonly<{ account: string; space: string }>;
type Person = Readonly<{ kind: "person"; id: string }>;
type Caller = Scope & (Person | Readonly<{ kind: "other" }>);
type State = "on" | "off";
type Input = Readonly<{ birth: string; tenure: string; requestId: string; state: State; expectedRevision: number }>;

type Receipt = Readonly<{
  v: 1; birth: string; revision: number; state: State; changed: boolean; effectiveChangeId: string | null;
  actor: Person; tenure: string; requestId: string; inputDigest: string; at: number;
}>;
type PriorReceipt = Omit<Receipt, "birth" | "effectiveChangeId" | "inputDigest"> &
  Partial<Pick<Receipt, "birth" | "effectiveChangeId" | "inputDigest">>;
type RequestRecord = { status: "absent" | "uncertain" } | { status: "committed"; receipt: PriorReceipt };
type Revisions = Readonly<{ decisionRevision: number; policyRevision: number }>;
type Position = Scope & Readonly<{ birth: string; operation: number }>;
type DecisionOperation = Revisions & Readonly<{ number: number; kind: "decision"; receipt: Receipt }>;
type Acknowledgement = Revisions & Readonly<{
  number: number; kind: "registry-ack"; target: number; outcome: "complete" | "superseded";
}>;
type Operation = DecisionOperation | Acknowledgement;
type Decision = Readonly<{
  state: State; revision: number; effectiveChangeId?: string | null;
  /** The changed decision operation, unaffected by any number of unchanged receipts. */
  operation?: number;
}>;

interface Snapshot {
  birth: string;
  lastOperation: number;
  policyRevision: number;
  decision: Decision;
  onReady: boolean;
  now: number;
  ownerTenure(person: string): string | undefined;
  /** Includes proven legacy receipts; throws if absence cannot be proved. */
  request(birth: string, requestId: string): RequestRecord;
  decisionOperation(number: number): DecisionOperation | undefined;
  closeAcknowledged(number: number, policyRevision: number): boolean;
}

/** Bound to one authenticated space. The callback has one consistent authority and store snapshot:
 * revalidate its dependencies at commit, and atomically append any returned operation with its
 * receipt or acknowledgement. Never return success on a lost commit reply. Read-only callbacks
 * must not append. An indeterminate admission must be visible to request reconciliation. */
interface Store {
  readonly scope: Scope;
  transact<T>(decide: (snapshot: Snapshot) => { result: T; append?: Operation }): Promise<T>;
}

type CloseEvidence = Position & Readonly<{ closed: true; laterStartsFenced: true }>;
type WriteResult = { status: "refused" | "conflict" | "unavailable" } | { status: "accepted"; receipt: PriorReceipt };

function coordinates(birth: string, requestId: string): void {
  assertIdToken(birth, "space birth");
  if (typeof requestId !== "string" || requestId.length === 0) throw new Error("a discovery request needs a request id");
}

function activeTenure(snapshot: Snapshot, caller: Caller): string | undefined {
  return caller.kind === "person" ? snapshot.ownerTenure(parseTagOwner(caller.id)) : undefined;
}

function nextNumber(snapshot: Snapshot): number {
  const number = snapshot.lastOperation + 1;
  if (!Number.isSafeInteger(number) || number < 1) throw new Error("discovery operation sequence exhausted");
  return number;
}

function makeDecision(snapshot: Snapshot, actor: Person, input: Input, inputDigest: string): DecisionOperation {
  const current = snapshot.decision;
  const changed = current.state !== input.state;
  const revision = current.revision + Number(changed);
  if (!Number.isSafeInteger(revision) || !Number.isSafeInteger(snapshot.now) || snapshot.now < 1)
    throw new Error("invalid discovery revision or commit time");
  const effectiveChangeId = changed ? input.requestId : revision === 0 ? null : current.effectiveChangeId;
  if (effectiveChangeId === undefined) throw new Error("discovery effective change identity is unavailable");
  const receipt: Receipt = { v: 1, birth: snapshot.birth, revision, state: input.state, changed, effectiveChangeId,
    actor: { kind: "person", id: actor.id }, tenure: input.tenure, requestId: input.requestId, inputDigest, at: snapshot.now };
  return { kind: "decision", number: nextNumber(snapshot), decisionRevision: current.revision,
    policyRevision: snapshot.policyRevision, receipt };
}

function enforcement(snapshot: Snapshot) {
  const { policyRevision, decision } = snapshot;
  const { state, revision, effectiveChangeId, operation } = decision;
  const current = { state, revision, ...(effectiveChangeId === undefined ? {} : { effectiveChangeId }) };
  if (state === "on") return current;
  if (operation !== undefined && snapshot.closeAcknowledged(operation, policyRevision))
    return { ...current, enforcement: "in-force" as const };
  return { ...current, enforcement: "pending" as const, reason: "registry-close-unconfirmed" };
}

/** Internal non-policy owner control. Only the trusted composition authenticates callers and
 * establishes scope, ownership and close evidence. Changed Off operations are durable work for
 * the registry; replay and unchanged receipts create no close work. The observer may reconcile
 * the registry against the current decision, but must never apply the target's old decision. */
export function discoveryOwnerControl(store: Store, observeClose: (position: Position) => Promise<CloseEvidence | undefined>) {
  const scope = { ...store.scope };
  const inScope = (caller: Scope) => caller.account === scope.account && caller.space === scope.space;
  const write = (caller: Caller, input: Input) => store.transact<WriteResult>(snapshot => {
    const tenure = activeTenure(snapshot, caller);
    if (caller.kind !== "person" || tenure === undefined) return { result: { status: "refused" } };
    coordinates(input.birth, input.requestId);
    if (input.birth !== snapshot.birth || input.tenure !== tenure) return { result: { status: "conflict" } };
    if ((input.state !== "on" && input.state !== "off") || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0)
      throw new Error("invalid discovery decision input");
    const { state, expectedRevision, birth, requestId } = input;
    const digest = contractDigest({ state, expectedRevision, birth, requestId, tenure });
    const prior = snapshot.request(birth, requestId);
    if (prior.status === "committed") {
      const { receipt } = prior;
      const same = receipt.actor.id === caller.id && receipt.tenure === tenure && receipt.state === state
        && (receipt.inputDigest === undefined || receipt.inputDigest === digest);
      return { result: same ? { status: "accepted", receipt } : { status: "conflict" } };
    }
    if (prior.status === "uncertain") return { result: { status: "unavailable" } };
    if (state === "on" && expectedRevision !== snapshot.decision.revision) return { result: { status: "conflict" } };
    if (state === "on" && !snapshot.onReady) return { result: { status: "unavailable" } };
    const append = makeDecision(snapshot, caller, input, digest);
    return { append, result: { status: "accepted", receipt: append.receipt } };
  });

  const read = (caller: Caller, query?: Readonly<{ birth: string; requestId: string }>) => store.transact<
    { status: "refused" } | { status: "read"; current: ReturnType<typeof enforcement>; request: RequestRecord | undefined }
  >(snapshot => {
    if (activeTenure(snapshot, caller) === undefined) return { result: { status: "refused" as const } };
    if (query) coordinates(query.birth, query.requestId);
    const request = query && snapshot.request(query.birth, query.requestId);
    return { result: { status: "read" as const, current: enforcement(snapshot), request } };
  });

  const acknowledgeClose = async (target: Readonly<{ birth: string; operation: number }>) => {
    const { birth, operation: number } = target;
    assertIdToken(birth, "space birth");
    if (!Number.isSafeInteger(number) || number < 1) return "unconfirmed";
    const position = { birth, operation: number, ...scope };
    const proof = await observeClose(position).catch(() => undefined);
    if (!proof || !inScope(proof) || proof.birth !== birth
      || proof.operation !== number || proof.closed !== true || proof.laterStartsFenced !== true) return "unconfirmed";
    return store.transact<"complete" | "superseded" | "unconfirmed">(snapshot => {
      if (snapshot.birth !== birth) return { result: "superseded" };
      const operation = snapshot.decisionOperation(number);
      if (!operation?.receipt.changed || operation.receipt.state !== "off") return { result: "unconfirmed" };
      const { decision, policyRevision } = snapshot;
      const current = decision.operation === operation.number && decision.revision === operation.receipt.revision
        && policyRevision === operation.policyRevision;
      if (current && snapshot.closeAcknowledged(operation.number, policyRevision)) return { result: "complete" };
      const result = current ? "complete" : "superseded";
      return { result, append: { kind: "registry-ack", number: nextNumber(snapshot), target: operation.number,
        decisionRevision: decision.revision, policyRevision, outcome: result } };
    });
  };

  return {
    write: (caller: Caller, input: Input): Promise<WriteResult> => inScope(caller) ? write(caller, input) : Promise.resolve({ status: "refused" }),
    read: (caller: Caller, query?: Readonly<{ birth: string; requestId: string }>): ReturnType<typeof read> =>
      inScope(caller) ? read(caller, query) : Promise.resolve({ status: "refused" }),
    acknowledgeClose,
  };
}
