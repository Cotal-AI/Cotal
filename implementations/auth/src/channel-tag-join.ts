import { randomUUID } from "node:crypto";
import type { NatsConnection } from "@nats-io/transport-node";
import { appendJoin, bindJoinBroker, joinFits, readJoinHistory, roomForRegistration, type AppendStatus, type JoinBroker, type JoinHistory } from "./channel-tag-join-broker.js";
import { bindInput, digest, encode, genesisState, joinKey, makeTerminal, reserveSlots,
  type JoinBinding, type JoinInput, type Marker, type Registration, type Terminal } from "./channel-tag-join-records.js";
import type { JoinCut, JoinPlacement, JoinProofs } from "./channel-tag-join-proof.js";
import { isTagAttemptId } from "./tag-store-broker.js";

export type { JoinAuthority, JoinCut, JoinPlacement, JoinPoint, JoinProofs, JoinWitness } from "./channel-tag-join-proof.js";
export type { JoinInput } from "./channel-tag-join-records.js";

export type JoinCreator = Readonly<{ ref: string }>;
type NoPublish = { status: "authority" | "capacity" | "collision" | "unresolved" };
type Admission = { status: "admitted"; creator: JoinCreator } | { status: "occupied" } | NoPublish;
type Resolution = { status: "terminal"; ref: string; outcome: Terminal["outcome"]; cleanupOwed: boolean }
  | { status: "excluded" | "unresolved" };
type Decision = Resolution | NoPublish;

export async function provisionJoin(nc: NatsConnection, placement: JoinPlacement, proofs: JoinProofs): Promise<JoinStore> {
  const broker = await bindJoinBroker(nc, placement, proofs, true);
  const history: JoinHistory = { state: genesisState(placement), points: [], spent: 0 };
  const result = await appendJoin(broker, history, { kind: "genesis", revision: placement.revision, floor: 0 }, placement.genesis);
  if (result !== "landed") throw new Error("join-first-use: genesis acknowledgement unproved");
  return checkedStore(broker);
}

export async function openJoin(nc: NatsConnection, placement: JoinPlacement, proofs: JoinProofs): Promise<JoinStore> {
  return checkedStore(await bindJoinBroker(nc, placement, proofs, false));
}

async function checkedStore(broker: JoinBroker) {
  const time = broker.authority.read();
  if (!time) throw new Error("join-epoch: independent writer epoch required");
  await readJoinHistory(broker, time.epoch);
  return new JoinStore(broker);
}

function cut(kind: JoinCut["kind"], binding: JoinBinding, epoch: number, selectedAt?: number): JoinCut {
  return { kind, binding: structuredClone(binding), epoch, expires: binding.expires, ...(selectedAt === undefined ? {} : { selectedAt }) };
}

function proof(history: JoinHistory, ref: string): Resolution {
  const row = history.state.registrations.get(ref);
  if (!row) return { status: "unresolved" };
  if (row.terminal) return { status: "terminal", ref, outcome: row.terminal.outcome,
    cleanupOwed: row.terminal.outcome.kind === "abort" && !row.cleaned };
  const attempt = row.fence ?? row.prepared;
  return { status: attempt && history.points[attempt.point.seq] ? "excluded" : "unresolved" };
}

type Frozen = { marker: Marker; markerId: string; terminal: Terminal };
function prepare(bound: JoinBroker, history: JoinHistory, row: Registration, ref: string, epoch: number,
  at: number, kind: Marker["kind"]): Frozen | null {
  const previous = history.points.at(-1)!;
  const markerId = randomUUID(), terminalId = randomUUID(), coordinate = { seq: previous.seq + 1, id: markerId };
  const markerPoint = { ...previous, ...coordinate };
  let terminal = makeTerminal(history.state, row, ref, coordinate, at, kind, null);
  const alternative = kind === "prepared" && !joinFits(bound, terminal, terminalId, markerPoint) ? "size" : null;
  if (alternative) terminal = makeTerminal(history.state, row, ref, coordinate, at, kind, alternative);
  const marker: Marker = { kind, ref, at, epoch, terminalId, digest: digest(encode(terminal)), alternative };
  return joinFits(bound, terminal, terminalId, markerPoint) && joinFits(bound, marker, markerId, previous) ? { marker, markerId, terminal } : null;
}

/** Private executable proof fixture. Only the smoke supplies placement, witness and epoch facts. */
export class JoinStore {
  readonly #creators = new WeakMap<JoinCreator, string>();
  constructor(private readonly broker: JoinBroker) {}

  async admit(input: JoinInput, epoch: number): Promise<Admission> {
    const request = structuredClone(input);
    const history = await readJoinHistory(this.broker, epoch);
    const now = this.#time(epoch, history);
    if (now >= request.expires) return { status: "authority" };
    const ref = randomUUID(), binding = bindInput(request, this.broker.placement.account, epoch, now, ref);
    if (history.state.keys.has(joinKey(binding))) return { status: "occupied" };
    const event = { kind: "registration" as const, binding, at: now, reserve: reserveSlots };
    if (history.state.registrations.size >= this.broker.placement.registrations
      || !joinFits(this.broker, event, ref, history.points.at(-1)!) || !roomForRegistration(this.broker, history, event, ref))
      return { status: "capacity" };
    const result = await this.broker.authority.accept(cut("registration", binding, epoch, now), () => appendJoin(this.broker, history, event, ref));
    if (result !== "landed") return { status: result };
    const creator = Object.freeze({ ref });
    this.#creators.set(creator, JSON.stringify(binding));
    return { status: "admitted", creator };
  }

  async decide(creator: JoinCreator): Promise<Decision> {
    const expected = this.#creators.get(creator);
    if (!expected) return { status: "authority" };
    const epoch = (JSON.parse(expected) as JoinBinding).epoch;
    const history = await readJoinHistory(this.broker, epoch);
    const row = history.state.registrations.get(creator.ref);
    if (!row || JSON.stringify(row.binding) !== expected) return { status: "authority" };
    if (row.terminal) return this.#receipt(history, row, creator.ref, epoch);
    if (row.prepared || row.fence) return { status: "unresolved" };
    const now = this.#time(epoch, history);
    if (now >= row.binding.expires) return { status: "authority" };
    const attempt = prepare(this.broker, history, row, creator.ref, epoch, now, "prepared");
    if (!attempt) return { status: "capacity" };
    const prepared = await this.broker.authority.accept(cut("prepare", row.binding, epoch, now),
      () => appendJoin(this.broker, history, attempt.marker, attempt.markerId));
    if (prepared !== "landed") return { status: prepared };
    const result = await this.#sendFrozen(attempt, row, epoch);
    if (result !== "landed") return { status: result };
    return this.inspect(creator.ref, epoch);
  }

  async inspect(ref: string, epoch: number): Promise<Resolution> {
    if (!isTagAttemptId(ref)) return { status: "unresolved" };
    const history = await readJoinHistory(this.broker, epoch);
    const row = history.state.registrations.get(ref);
    return row?.terminal ? this.#receipt(history, row, ref, epoch) : proof(history, ref);
  }

  async recover(ref: string, epoch: number): Promise<Resolution> {
    const history = await readJoinHistory(this.broker, epoch);
    const row = history.state.registrations.get(ref);
    if (!row) return { status: "unresolved" };
    if (row.terminal) return this.#clean(history, row, ref, epoch);
    const now = this.#time(epoch, history);
    if (row.fence || now >= row.binding.expires || !this.broker.authority.excludes(row.binding.epoch, epoch)) return proof(history, ref);
    const attempt = prepare(this.broker, history, row, ref, epoch, now, "fence");
    if (!attempt) return { status: "unresolved" };
    const result = await this.broker.authority.accept(cut("recovery", row.binding, epoch, now), () => {
      if (!this.broker.authority.excludes(row.binding.epoch, epoch)) return Promise.resolve("unresolved" as const);
      return appendJoin(this.broker, history, attempt.marker, attempt.markerId);
    });
    if (result !== "landed" || await this.#sendFrozen(attempt, row, epoch) !== "landed") return { status: "unresolved" };
    const proved = await readJoinHistory(this.broker, epoch);
    return this.#clean(proved, proved.state.registrations.get(ref)!, ref, epoch);
  }

  async #sendFrozen(attempt: Frozen, row: Registration, epoch: number): Promise<AppendStatus | "authority"> {
    const history = await readJoinHistory(this.broker, epoch);
    const { terminal, marker } = attempt;
    const landed = history.state.registrations.get(marker.ref);
    const markerProof = marker.kind === "prepared" ? landed?.prepared : landed?.fence;
    const previous = history.points.at(-1)!;
    if (!markerProof || markerProof.point.id !== attempt.markerId || markerProof.point.seq !== terminal.marker.seq
      || markerProof.digest !== digest(encode(terminal)) || landed?.terminal) return "unresolved";
    if (previous.id !== markerProof.point.id) return "collision";
    return this.broker.authority.accept(cut(marker.kind === "prepared" ? "terminal" : "recovery", row.binding, epoch, terminal.at), () => {
      if (marker.kind === "fence" && !this.broker.authority.excludes(row.binding.epoch, epoch)) return Promise.resolve("unresolved" as const);
      return appendJoin(this.broker, history, terminal, marker.terminalId);
    });
  }

  async #clean(history: JoinHistory, row: Registration, ref: string, epoch: number): Promise<Resolution> {
    if (row.terminal?.outcome.kind !== "abort" || row.cleaned) return this.#receipt(history, row, ref, epoch);
    if (row.fence?.epoch !== epoch || !this.broker.authority.excludes(row.binding.epoch, epoch)) return { status: "unresolved" };
    const result = await this.broker.authority.accept({ ...cut("recovery", row.binding, epoch), expires: Number.MAX_SAFE_INTEGER }, () => {
      if (!this.broker.authority.excludes(row.binding.epoch, epoch)) return Promise.resolve("unresolved" as const);
      return appendJoin(this.broker, history, { kind: "cleanup", ref, epoch }, randomUUID());
    });
    if (result !== "landed") return { status: "unresolved" };
    return this.inspect(ref, epoch);
  }

  async #receipt(history: JoinHistory, row: Registration, ref: string, epoch: number): Promise<Resolution> {
    const kind = row.terminal?.outcome.kind === "abort" ? "recovery" : "receipt";
    const result = await this.broker.authority.accept(cut(kind, row.binding, epoch), async () => proof(history, ref));
    return result === "authority" ? { status: "unresolved" } : result;
  }

  #time(epoch: number, history: JoinHistory) {
    const facts = this.broker.authority.read(epoch);
    if (!facts || !Number.isSafeInteger(facts.now) || facts.now <= 0 || facts.now < history.state.lastTime)
      throw new Error("join-epoch: trusted time or writer epoch unproved");
    return facts.now;
  }
}
