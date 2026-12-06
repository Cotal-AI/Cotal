import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { cpSync, renameSync, rmSync } from "node:fs";
import { BROKER_USER_INFO_SUBJECT, credsFromJwt, newIdentity, standaloneConnectOpts } from "@cotal-ai/core";
import { jetstreamManager, type JetStreamManager } from "@nats-io/jetstream";
import { encodeUser } from "@nats-io/jwt";
import { fromPublic, fromSeed } from "@nats-io/nkeys";
import { connect, type NatsConnection } from "@nats-io/transport-node";
import type { JoinAuthority, JoinCut, JoinInput, JoinPlacement, JoinPoint, JoinProofs, JoinStore, JoinWitness } from "../src/channel-tag-join.js";
import type { TagAssignment, VerifiedTagObject, VerifiedTagOwner, VerifiedTagWriter } from "../src/tag-store-records.js";
import { openJoin, provisionJoin } from "../src/channel-tag-join.js";
import { startHostedAuthFixture, type HostedAuthFixture } from "./_hosted-auth-fixture.js";

export const revision = "9007199254740994";
export const nextRevision = "9007199254740995";
export const at = 1000;
export const until = 2000;
export const owner = ["https://example.test/issuer", "owner"] as const as VerifiedTagOwner;
export const target = { kind: "channel", id: "build" } as const as VerifiedTagObject;
export const person = (id: VerifiedTagOwner): VerifiedTagWriter => ({ kind: "person", id } as TagAssignment["addedBy"]) as VerifiedTagWriter;
export const writer = person(owner);
export const dupeMs = 120;
export const defaultMessageSize = 4096;

export function input(operationId: string, fields: Partial<JoinInput> = {}): JoinInput {
  return { operationId, interval: "member-1", ceiling: "registration-ceiling", expires: until, revision,
    mutation: { object: target, owner, writer, tag: "team:eng", op: "add" }, ...fields };
}

export function latch() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { release, wait };
}

// STAND-IN: the witness lives outside the snapshotted broker. An intent is possible history,
// never a decision. A test must explicitly supply the independent no-restore + drain proof.
export class FixtureWitness implements JoinWitness {
  private claimPlacement: JoinPlacement | undefined;
  private tip: JoinPoint | undefined;
  private pending = new Map<string, JoinPoint>();
  private drained = new Map<string, number>();

  attestDrainedPrefix(epoch: number): void {
    for (const id of this.pending.keys()) this.drained.set(id, epoch);
  }

  claim(placement: JoinPlacement): boolean {
    if (this.claimPlacement) return false;
    this.claimPlacement = placement;
    return true;
  }

  begin(previous: JoinPoint | null, next: JoinPoint): boolean {
    if (this.claimPlacement?.genesis !== next.genesis || this.claimPlacement.account !== next.account
      || (previous === null ? this.tip !== undefined : !samePoint(previous, this.tip))) return false;
    this.pending.set(next.id, next);
    return true;
  }

  check(prefix: readonly JoinPoint[], epoch: number): boolean {
    const tip = prefix.at(-1);
    if (!tip || tip.genesis !== this.claimPlacement?.genesis || tip.account !== this.claimPlacement.account
      || this.tip && !samePoint(prefix[this.tip.seq - 1], this.tip)) return false;
    const old = this.tip?.seq ?? 0;
    if (prefix.slice(old).some(point => !samePoint(point, this.pending.get(point.id)))) return false;
    const missing = [...this.pending.values()].filter(point => point.seq > tip.seq);
    if (missing.some(point => this.drained.get(point.id) !== epoch)) return false;
    this.tip = tip;
    this.pending.clear();
    this.drained.clear();
    return true;
  }

  settle(next: JoinPoint, disposition: "landed" | "excluded"): void {
    if (!samePoint(next, this.pending.get(next.id))) return;
    if (disposition === "landed" && next.seq === (this.tip?.seq ?? 0) + 1) this.tip = next;
    this.pending.delete(next.id);
  }
}

function samePoint(left: JoinPoint | undefined, right: JoinPoint | undefined) {
  return !!left && !!right && left.genesis === right.genesis && left.created === right.created && left.seq === right.seq
    && left.account === right.account && left.stream === right.stream && left.config === right.config && left.id === right.id && left.digest === right.digest
    && left.revision === right.revision && left.auditSeq === right.auditSeq && left.floor === right.floor;
}

// STAND-IN: the fixture is the only publisher. Grant/clock/epoch are held through native
// acceptance, including asynchronous transport. A barrier before the cut can revoke them.
export class FixtureAuthority implements JoinAuthority {
  epoch: number | null = 1;
  now = at;
  allowed = true;
  fenced = false;
  beforeRegistration: (() => Promise<void>) | undefined;
  beforeTerminal: (() => Promise<void>) | undefined;
  private held = 0;

  change(update: () => void) {
    assert.equal(this.held, 0, "authority change attempted during the acceptance interval");
    update();
  }

  read(epoch?: number) { return this.epoch === null || (epoch !== undefined && epoch !== this.epoch) ? null : { now: this.now, epoch: this.epoch }; }
  budget(_placement: JoinPlacement): boolean { return true; }
  excludes(oldEpoch: number, epoch: number): boolean { return this.fenced && this.epoch === epoch && epoch > oldEpoch; }

  async accept<T>(cut: JoinCut, append: () => Promise<T>): Promise<T | "authority"> {
    const terminal = cut.kind === "terminal";
    if (terminal) await this.beforeTerminal?.();
    if (cut.kind === "registration") await this.beforeRegistration?.();
    const facts = this.read(cut.epoch);
    if (!facts || facts.now >= cut.expires || (cut.selectedAt !== undefined && cut.selectedAt !== facts.now)
      || (cut.kind !== "recovery" && !this.allowed)) return "authority";
    this.held++;
    try { return await append(); }
    finally { this.held--; }
  }
}

export type Fixture = {
  broker: HostedAuthFixture; placement: JoinPlacement; witness: FixtureWitness; authority: FixtureAuthority;
  proofs: JoinProofs; nc: NatsConnection; observer: JetStreamManager; dial(): Promise<NatsConnection>;
  reconnect(): Promise<void>; close(): Promise<void>;
};

export async function setup(options: Partial<JoinPlacement> = {}): Promise<Fixture> {
  const broker = await startHostedAuthFixture("join-proof", 1, { maxPayload: 16_384, keepFiles: true });
  const account = broker.accounts[0]!;
  const id = newIdentity();
  const jwt = await encodeUser("join-proof-fixture", fromPublic(id.id), fromPublic(account.accountPublicKey), {
    pub: { allow: ["$JS.API.>", "$KV.join_fixture.>", BROKER_USER_INFO_SUBJECT] }, sub: { allow: [`_INBOX_${id.id}.>`] },
  }, { signer: fromSeed(new TextEncoder().encode(account.auth.account.signingSeed)), exp: Math.floor(Date.now() / 1000) + 600 });
  const witness = new FixtureWitness(), authority = new FixtureAuthority();
  const proofs = { witness, authority };
  const placement: JoinPlacement = { account: account.accountPublicKey, user: id.id, genesis: randomUUID(),
    maxMessages: 32, maxBytes: 140_000, maxMessageSize: defaultMessageSize, duplicateWindow: dupeMs * 1_000_000,
    registrations: 4, revision, ...options };
  const connections: NatsConnection[] = [];
  const dial = async () => {
    const nc = await connect({ servers: broker.servers, ...standaloneConnectOpts({ creds: credsFromJwt(jwt, id), tls: false }), reconnect: false });
    connections.push(nc);
    return nc;
  };
  const fixture: Fixture = { broker, placement, witness, authority, proofs, dial, nc: await dial(), observer: await jetstreamManager(await dial()),
    async reconnect() { fixture.nc = await dial(); fixture.observer = await jetstreamManager(await dial()); },
    async close() {
      try { await Promise.all(connections.map(nc => nc.close())); await broker.close(); }
      finally { rmSync(broker.dir, { recursive: true, force: true }); }
    },
  };
  return fixture;
}

export async function using(run: (fixture: Fixture, store: JoinStore) => Promise<void>, options?: Partial<JoinPlacement>) {
  const f = await setup(options);
  try { await run(f, await provisionJoin(f.nc, f.placement, f.proofs)); }
  finally { await f.close(); }
}

export function reopen(f: Fixture, proofs: JoinProofs = f.proofs) { return openJoin(f.nc, f.placement, proofs); }

export function snapshot(f: Fixture) {
  cpSync(join(f.broker.dir, "js-primary"), join(f.broker.dir, "checkpoint"), { recursive: true });
}

export async function restart(f: Fixture, restore = false) {
  await f.broker.stopBroker();
  if (restore) {
    const live = join(f.broker.dir, "js-primary"), saved = join(f.broker.dir, "checkpoint");
    renameSync(live, join(f.broker.dir, "newer"));
    renameSync(saved, live);
  }
  await f.broker.restartBroker();
  await f.reconnect();
}

export function intercept(nc: NatsConnection, publish: (send: () => ReturnType<NatsConnection["request"]>, body: Uint8Array) => ReturnType<NatsConnection["request"]>) {
  const original = nc.request;
  nc.request = function(subject, data, options) {
    if (subject !== "$KV.join_fixture.entry.v1") return original.call(this, subject, data, options);
    assert.ok(data instanceof Uint8Array);
    return publish(() => original.call(this, subject, data, options), data);
  };
  return () => { nc.request = original; };
}

export async function discardAck(send: () => ReturnType<NatsConnection["request"]>): Promise<never> {
  await send();
  throw new Error("fixture lost acknowledgement");
}
