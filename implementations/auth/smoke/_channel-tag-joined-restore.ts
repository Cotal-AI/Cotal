import assert from "node:assert/strict";
import { cpSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { jetstreamManager } from "@nats-io/jetstream";
import { pinnedChannelTagAuthority } from "../src/channel-tag-policy.js";
import { liveFloor, recoverChannelTagEntries, type RegistrationSnapshot } from "../src/channel-tag-store.js";
import { decide, fixture, oneEndRetainedBytes, openConnection, person, pin, policyModule, reply, revision, type Fixture } from "./_channel-tag-decision-fixture.js";
import { effectFixture } from "./channel-tag-decision-effects.js";
import { startHostedAuthFixture, type HostedAuthAccount, type HostedAuthFixture } from "./_hosted-auth-fixture.js";
import { neutralSave } from "./_channel-tag-save-process.js";
import { eventHeader, retained } from "./_channel-tag-saved-request.js";

const sends = (options: { headers?: { get(name: string): string | null | undefined } } | undefined, kind: string) =>
  options?.headers?.get(eventHeader)?.startsWith(`${kind}:`) === true;

async function kinds(f: Fixture, from: number) {
  return (await retained(f, from)).map(message => message.header?.get(eventHeader)?.split(":", 1)[0]);
}

async function inspectResults(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const landed = await effectFixture(broker, account, neutralSave);
  try {
    const { f } = landed;
    const original = await f.register(person, "7");
    const before = await f.read(), basis = await pin(f);
    assert.equal((await decide(f, original, basis)).kind, "stored");
    const after = await f.read();
    assert.equal(after.position, before.position + 2);
    const ticket = { key: original.key, attempt: original.attempt, basis: before.position };
    assert.equal(await pinnedChannelTagAuthority(basis!)?.inspectSaveAttempt?.(ticket), "stored");
    assert.deepEqual(await f.read(), after);
  } finally { await landed.f.close(); }
  const { f } = await effectFixture(broker, account, neutralSave);
  try {
    assert(policyModule);
    const original = await f.register(person, "7");
    const before = await f.read(), basis = await pin(f);
    const nc = f.writer.nc, request = nc.request;
    nc.request = function(subject, data, options) {
      if (subject === f.subject && sends(options, "save")) throw new Error("transport could not prove dispatch");
      return request.call(this, subject, data, options);
    };
    try { assert.deepEqual(await decide(f, original, basis), { kind: "unresolved", application: { kind: "silent" } }); }
    finally { nc.request = request; }
    const prepared = { ...before, position: before.position + 1 };
    assert.deepEqual(await f.read(), prepared);
    const replacement = await openConnection(broker, account);
    try {
      // STAND-IN: the drain certificate lets the replacement open past the unsent Save.
      f.placementAuthority.witness.certifyDrained(prepared.position + 1, f.placementAuthority.read()!.epoch);
      const reopened = await policyModule.openChannelTagPolicyStore({ ...f.openOptions, ...replacement });
      const binding = pinnedChannelTagAuthority(await policyModule.pinChannelTagSpace(reopened));
      assert(binding?.inspectSaveAttempt);
      const ticket = f.abandoned[0]!;
      assert.equal(await binding.inspectSaveAttempt(ticket), "unresolved", "a landed marker with no successor proves nothing");
      assert.deepEqual(await f.read(), prepared);
      // Changed: recovery no longer initiates a new cleanup append (no supported acceptance-bound proof in this revision); the earlier healthy dispatch remains historical evidence for the pre-dispatch guard.
      assert.equal(await recoverChannelTagEntries(reopened, ticket), "owed");
      assert.equal(await binding.inspectSaveAttempt(ticket), "excluded", "a recovered abort is a different verified successor");
    } finally { await replacement.nc.close(); }
  } finally { await f.close(); }
}

async function successorGap(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const { f } = await effectFixture(broker, account, neutralSave);
  try {
    assert(policyModule);
    const original = await f.register(person, "7");
    const before = await f.read(), basis = await pin(f);
    const binding = pinnedChannelTagAuthority(basis!);
    assert(binding?.inspectSaveAttempt);
    const other = await policyModule.openChannelTagPolicyStore({ ...f.openOptions, ...f.inspector });
    const nc = f.writer.nc, request = nc.request;
    let marker: RegistrationSnapshot | undefined;
    f.placementAuthority.beforeAccept = async cut => { if (cut.kind === "save") marker = await other.read(); };
    nc.request = async function(subject, data, options) {
      if (subject === f.subject && sends(options, "save")) {
        assert(marker);
        assert.equal(await other.append(marker, { ...marker.head, fence: marker.head.fence + 1 }), "landed");
      }
      return request.call(this, subject, data, options);
    };
    try { assert.deepEqual(await decide(f, original, basis), { kind: "unresolved", application: { kind: "silent" } }); }
    finally { nc.request = request; f.placementAuthority.beforeAccept = undefined; }
    const winner = await other.read();
    assert(winner);
    assert.equal(await other.append(winner, { ...winner.head, fence: winner.head.fence + 1 }), "landed");
    const after = { position: before.position + 3, head: { ...before.head, fence: before.head.fence + 2 } };
    assert.deepEqual(await f.read(), after);
    const ticket = f.abandoned[0]!;
    assert.equal(await binding.inspectSaveAttempt(ticket), "excluded", "the intact successor excludes only that attempt");
    let skipped = false;
    nc.request = function(subject, data, options) {
      if (subject !== `$JS.API.STREAM.MSG.GET.${f.stream}` || !(data instanceof Uint8Array)
        || JSON.parse(Buffer.from(data).toString()).seq !== before.position + 2) return request.call(this, subject, data, options);
      skipped = true;
      return request.call(this, subject, Buffer.from(JSON.stringify({ seq: before.position + 3 })), options);
    };
    let failure: unknown;
    try { failure = await binding.inspectSaveAttempt(ticket).then(() => undefined, (error: unknown) => error); }
    finally { nc.request = request; }
    assert.equal(skipped, true, "the read of the attempted successor slot was redirected");
    assert(failure instanceof Error);
    assert.match(failure.message, /invalid retained history transition/);
    assert.match(String((failure.cause as Error | undefined)?.message), /wrong native predecessor or transition header/);
    assert.deepEqual(await f.read(), after);
    assert.equal(after.head.registrations[original.key]?.terminal, undefined);
  } finally { await f.close(); }
}

type RestoreVariant = "after-save" | "at-marker" | "witness-at-marker";

function holds(dir: string, needles: Buffer[]) {
  return readdirSync(dir, { recursive: true }).some(name => {
    const path = join(dir, String(name));
    return statSync(path).isFile() && needles.every(needle => readFileSync(path).includes(needle));
  });
}

// A heuristic, not a proof of completeness: the copy is retaken until one stored file holds the id and the exact bytes of the last acknowledged message.
// Other files of the copy are not read.
async function copyHoldingTip(f: Fixture, live: string, saved: string) {
  const tip = await f.manager.streams.getMessage(f.stream, { last_by_subj: f.subject });
  assert(tip?.header);
  const needles = [Buffer.from(tip.header.get("Nats-Msg-Id")), Buffer.from(tip.data)];
  for (let attempt = 0; attempt < 40; attempt++) {
    rmSync(saved, { recursive: true, force: true });
    cpSync(live, saved, { recursive: true });
    if (holds(saved, needles)) return tip.seq;
    await delay(50);
  }
  throw new Error("the copy never held the last acknowledged message");
}

async function restoreCopy(broker: HostedAuthFixture, account: HostedAuthAccount, stream: string, live: string, saved: string) {
  await broker.stopBroker();
  renameSync(live, join(broker.dir, "newer"));
  renameSync(saved, live);
  await broker.restartBroker();
  const fresh = await openConnection(broker, account);
  const inspector = await jetstreamManager(fresh.nc);
  for (let attempt = 0; ; attempt++) {
    try { await inspector.streams.info(stream); break; }
    catch (error) { if (attempt >= 100) throw error; await delay(100); }
  }
  return { fresh, inspector };
}

async function restoredSave(variant: RestoreVariant) {
  const broker = await startHostedAuthFixture("tagrestoresave", 1, { keepFiles: true });
  const account = broker.accounts[0]!;
  let f: Fixture | undefined;
  try {
    const fx = (await effectFixture(broker, account, neutralSave)).f;
    f = fx;
    assert(policyModule);
    const original = await fx.register(person, "7");
    const registered = await fx.read(), basis = await pin(fx);
    const live = join(broker.dir, "js-primary"), saved = join(broker.dir, "checkpoint");
    const { subject, writer, openOptions, stream, placementAuthority } = fx;
    const request = writer.nc.request;
    let copied: { seq: number; witness: ReturnType<typeof placementAuthority.witness.snapshot> } | undefined;
    const copy = async () => { copied = { seq: await copyHoldingTip(fx, live, saved), witness: placementAuthority.witness.snapshot() }; };
    if (variant === "after-save") await copy();
    else {
      writer.nc.request = async function(name, body, options) {
        if (name === subject && sends(options, "save")) await copy();
        return request.call(this, name, body, options);
      };
    }
    try { assert.equal((await decide(fx, original, basis)).kind, "stored"); }
    finally { writer.nc.request = request; }
    assert.equal((await fx.read()).position, registered.position + 2, "the Save landed after the copy was taken");
    const checkpoint = variant === "after-save" ? registered : { ...registered, position: registered.position + 1 };
    assert.equal(copied?.seq, checkpoint.position, "the copy holds exactly the checkpoint");
    if (variant === "witness-at-marker") {
      const { witness } = copied!;
      assert.equal(witness.tip?.seq, checkpoint.position, "the witness had recorded the marker");
      assert.deepEqual(witness.pending.map(([, point]) => point.seq), [checkpoint.position + 1], "and the Save as possibly landed");
      placementAuthority.witness.restore(witness);
    }
    const witness = placementAuthority.witness.snapshot();
    const { fresh, inspector } = await restoreCopy(broker, account, stream, live, saved);
    try {
      const message = await inspector.streams.getMessage(stream, { last_by_subj: subject });
      assert.deepEqual({ position: message?.seq, head: message?.json() }, checkpoint);
      await assert.rejects(() => policyModule!.openChannelTagPolicyStore({ ...openOptions, ...fresh }),
        { name: "ChannelTagStoreUnavailable", message: /checkpoint cannot prove current history through possible suffix/ });
      assert.equal((await inspector.streams.info(stream)).state.last_seq, checkpoint.position, "the refused open appended nothing");
      assert.deepEqual(placementAuthority.witness.snapshot(), witness, "refusing to open changes nothing in the witness");
    } finally { await fresh.nc.close(); }
  } finally {
    if (f) await Promise.all([f.writer.nc.close(), f.inspector.nc.close()]);
    await broker.close();
    rmSync(broker.dir, { recursive: true, force: true });
  }
}

async function lostRecoveryMarkerRestored() {
  const broker = await startHostedAuthFixture("tagrestoremarker", 1, { keepFiles: true });
  const account = broker.accounts[0]!;
  let f: Fixture | undefined, replacement: Awaited<ReturnType<typeof openConnection>> | undefined;
  try {
    const fx = (await effectFixture(broker, account, neutralSave)).f;
    f = fx;
    assert(policyModule);
    const original = await fx.register(person, "7");
    const before = await fx.read(), basis = await pin(fx);
    const request = fx.writer.nc.request;
    fx.writer.nc.request = function(subject, data, options) {
      if (subject === fx.subject && sends(options, "save")) throw new Error("transport could not prove dispatch");
      return request.call(this, subject, data, options);
    };
    try { assert.deepEqual(await decide(fx, original, basis), { kind: "unresolved", application: { kind: "silent" } }); }
    finally { fx.writer.nc.request = request; }
    const prepared = before.position + 1, live = join(broker.dir, "js-primary"), saved = join(broker.dir, "checkpoint");
    assert.equal(await copyHoldingTip(fx, live, saved), prepared, "the copy holds the landed marker and nothing after it");
    const { witness } = fx.placementAuthority;
    // STAND-IN: the drain certificate lets the replacement open past the unsent Save and append the recovery marker at the next position.
    witness.certifyDrained(prepared + 1, fx.placementAuthority.read()!.epoch);
    const opened = await openConnection(broker, account);
    replacement = opened;
    const reopened = await policyModule.openChannelTagPolicyStore({ ...fx.openOptions, ...opened });
    const send = opened.nc.request;
    opened.nc.request = async function(subject, data, options) {
      const ack = await send.call(this, subject, data, options);
      if (subject === fx.subject && sends(options, "recovery")) throw new Error("fixture withheld the actual recovery acknowledgement");
      return ack;
    };
    try { assert.equal(await recoverChannelTagEntries(reopened, fx.abandoned[0]!), "owed"); }
    finally { opened.nc.request = send; }
    assert.equal((await fx.manager.streams.info(fx.stream)).state.last_seq, prepared + 1, "the recovery marker landed although its acknowledgement was lost");
    const state = witness.snapshot();
    const { fresh, inspector } = await restoreCopy(broker, account, fx.stream, live, saved);
    try {
      assert.equal((await inspector.streams.info(fx.stream)).state.last_seq, prepared, "the broker is back before the recovery marker");
      await assert.rejects(() => policyModule!.openChannelTagPolicyStore({ ...fx.openOptions, ...fresh }),
        { name: "ChannelTagStoreUnavailable", message: /checkpoint cannot prove current history through possible suffix/ });
      assert.equal((await inspector.streams.info(fx.stream)).state.last_seq, prepared, "the refused open appended nothing");
      assert.deepEqual(witness.snapshot(), state, "refusing to open changes nothing in the witness");
    } finally { await fresh.nc.close(); }
  } finally {
    await replacement?.nc.close();
    if (f) await Promise.all([f.writer.nc.close(), f.inspector.nc.close()]);
    await broker.close();
    rmSync(broker.dir, { recursive: true, force: true });
  }
}

async function outsideSuffixRestored() {
  const broker = await startHostedAuthFixture("tagrestoreouter", 1, { keepFiles: true });
  const account = broker.accounts[0]!;
  let f: Fixture | undefined;
  const extra: Awaited<ReturnType<typeof openConnection>>[] = [];
  try {
    const fx = await fixture(broker, account);
    f = fx;
    assert(policyModule && fx.pinnedStore);
    const { witness } = fx.placementAuthority, live = join(broker.dir, "js-primary"), saved = join(broker.dir, "checkpoint");
    const checked = { opens: 0, refusals: 0, sequenceReads: 0 };
    await fx.pinnedStore.read();
    const tip = (await fx.manager.streams.info(fx.stream)).state.last_seq;
    assert.equal(await copyHoldingTip(fx, live, saved), tip, "the copy holds the whole history");
    const w0 = witness.snapshot();
    // The outside record changes the context only; every registration stays as it was.
    await fx.editFixtureHead(head => ({ ...head, now: 1100, lastTime: 1100 }));
    const outside = await fx.manager.streams.getMessage(fx.stream, { seq: tip + 1 });
    assert.equal((await fx.manager.streams.info(fx.stream)).state.last_seq, tip + 1, "one outside record is placed");
    checked.sequenceReads++;
    const id = outside?.header?.get("Nats-Msg-Id"), body = outside ? Buffer.from(outside.data).toString() : undefined;
    assert(id && body);
    const open = async (connection: Awaited<ReturnType<typeof openConnection>>) =>
      (await policyModule!.openChannelTagPolicyStore({ ...fx.openOptions, ...connection })).read();
    const second = await openConnection(broker, account);
    extra.push(second);
    const intact = await open(second);
    checked.opens++;
    assert.equal(intact?.revision, tip + 1, "the intact history opens at the outside record");
    assert.equal(intact?.head.now, 1100, "and carries the edited context");
    const { fresh, inspector } = await restoreCopy(broker, account, fx.stream, live, saved);
    extra.push(fresh);
    assert.equal((await inspector.streams.info(fx.stream)).state.last_seq, tip, "the broker is back before the outside record");
    checked.sequenceReads++;
    witness.restore(w0);
    const alone = await open(fresh);
    checked.opens++;
    assert.equal(alone?.revision, tip, "the restored history by itself opens");
    // STAND-IN: the witness is told that the outside record existed; its position is not certified as drained.
    witness.noteExternal(id, tip + 1, body);
    const state = witness.snapshot();
    await assert.rejects(() => open(fresh), { name: "ChannelTagStoreUnavailable", message: /checkpoint cannot prove current history through possible suffix/ });
    checked.refusals++;
    assert.equal((await inspector.streams.info(fx.stream)).state.last_seq, tip, "the refused open appended nothing");
    checked.sequenceReads++;
    assert.deepEqual(witness.snapshot(), state, "refusing to open changes nothing in the witness");
    assert.deepEqual(checked, { opens: 2, refusals: 1, sequenceReads: 3 });
  } finally {
    await Promise.all(extra.map(connection => connection.nc.close()));
    if (f) await Promise.all([f.writer.nc.close(), f.inspector.nc.close()]);
    await broker.close();
    rmSync(broker.dir, { recursive: true, force: true });
  }
}

async function lostRecoveryAck(broker: HostedAuthFixture, account: HostedAuthAccount, lost: "recovery" | "terminal") {
  for (const limit of [{ maxRetainedMessages: 10 }, { maxRetainedBytes: oneEndRetainedBytes(account.space, 66_000, 8192) }]) {
    const f = await fixture(broker, account, { capacity: 8, maxHeadBytes: 8192, ...limit });
    try {
      const original = await f.register();
      const before = await f.read();
      f.loseOwner();
      assert.deepEqual(await decide(f, original, await pin(f)), { kind: "unresolved", application: reply(original.transportId, "U") });
      const nc = f.writer.nc, request = nc.request;
      let withheld = 0;
      nc.request = async function(subject, data, options) {
        const ack = await request.call(this, subject, data, options);
        if (subject === f.subject && sends(options, lost)) {
          assert.equal(ack.json<{ seq: number }>().seq, before.position + (lost === "recovery" ? 1 : 2));
          withheld++;
          throw new Error(`fixture withheld the actual ${lost} acknowledgement`);
        }
        return ack;
      };
      const fenced = { ...before.head, fence: before.head.fence + 1 };
      const first = await recoverChannelTagEntries(f.authority.store, f.abandoned[0]!).finally(() => { nc.request = request; });
      assert.equal(withheld, 1);
      const middle = await f.read();
      const second = await recoverChannelTagEntries(f.authority.store, f.abandoned[0]!);
      if (lost === "recovery") {
        assert.deepEqual([first, second], ["owed", "owed"]);
        assert.deepEqual(middle, { position: before.position + 1, head: fenced });
        assert.deepEqual(await kinds(f, before.position + 1), ["recovery"]);
      } else {
        // Changed: recovery no longer initiates a new cleanup append (no supported acceptance-bound proof in this revision); the earlier healthy dispatch remains historical evidence for the pre-dispatch guard.
        assert.deepEqual([first, second], ["owed", "owed"]);
        assert.deepEqual(middle, { position: before.position + 2, head: { ...fenced, registrations: { [original.key]: {
          ...before.head.registrations[original.key], terminal: { kind: "stop", phase: "before-target", reason: "A", at: before.head.now,
            predecessor: before.position + 1, revision } } } } });
        assert.deepEqual(await kinds(f, before.position + 1), ["recovery", "terminal"]);
      }
      assert.deepEqual(await f.read(), middle, "the second recovery appends nothing");
    } finally { await f.close(); }
  }
}

async function sharedBerth(broker: HostedAuthFixture, account: HostedAuthAccount, expired: boolean) {
  const f = await fixture(broker, account, { capacity: 8, maxHeadBytes: 8192, maxRetainedMessages: 10 });
  try {
    assert(policyModule);
    const original = await f.register();
    const registered = await f.read();
    if (expired) {
      await f.editFixtureHead(head => ({ ...head, now: 1100, lastTime: 1100 }));
    } else {
      const other = await policyModule.openChannelTagPolicyStore({ ...f.openOptions, ...f.inspector });
      const snapshot = await other.read();
      assert(snapshot);
      assert.equal(await other.append(snapshot, { ...snapshot.head, fence: snapshot.head.fence + 1 }), "landed");
      f.loseOwner();
    }
    const before = await f.read();
    assert.equal(before.position, registered.position + 1);
    assert.deepEqual(await decide(f, original, await pin(f)), { kind: "unresolved", application: reply(original.transportId, "U") });
    if (expired) {
      const checkpointed = await f.read();
      assert.deepEqual(checkpointed, { ...before, position: before.position + 1 }, "the expired close checkpoints but changes no head");
      const state = (await f.manager.streams.info(f.stream)).state;
      assert.deepEqual({ first: state.first_seq, last: state.last_seq, messages: state.messages },
        { first: checkpointed.position, last: checkpointed.position, messages: 1 });
      const checkpoint = await f.manager.streams.getMessage(f.stream, { seq: checkpointed.position });
      assert(checkpoint?.header);
      assert.equal(checkpoint.header.get(eventHeader)?.split(":", 1)[0], "checkpoint");
      assert.equal(checkpoint.header?.get("Nats-Rollup"), "sub");
      assert.equal(await recoverChannelTagEntries(f.authority.store, { owner: f.authority.owner }), "owed");
      assert.deepEqual(await f.read(), checkpointed);
      const snapshot = await f.authority.store.read();
      assert(snapshot);
      const floor = liveFloor(snapshot.head);
      assert.equal(floor, 1001);
      assert.equal(await f.authority.store.append(snapshot, { ...snapshot.head, floor }), "landed");
      const stored = await f.read();
      assert.equal(stored.head.floor, 1001);
      assert.deepEqual(stored.head.registrations[original.key], snapshot.head.registrations[original.key]);
    } else {
      assert.deepEqual(await f.read(), before);
      // Changed: recovery no longer initiates a new cleanup append (no supported acceptance-bound proof in this revision); the earlier healthy dispatch remains historical evidence for the pre-dispatch guard.
      assert.equal(await recoverChannelTagEntries(f.authority.store, f.abandoned[0]!), "owed");
      assert.deepEqual(await kinds(f, registered.position + 1), ["control", "recovery", "terminal"]);
      assert.equal((await f.read()).position, before.position + 2);
    }
  } finally { await f.close(); }
}

export function joinedRestoreCells(broker: HostedAuthFixture, account: HostedAuthAccount) {
  return [
    ["P4 inspecting a Save attempt reports stored, unresolved without a successor, and excluded after a recovered abort", () => inspectResults(broker, account)],
    ["P4 a gapped slot after the attempted successor refuses before establishing exclusion", () => successorGap(broker, account)],
    ["P4 STAND-IN witness and its call site in the shipped open: a restored broker cannot open past a landed Save or a landed Save marker, even when the witness is restored to the marker", async () => {
      for (const variant of ["after-save", "at-marker", "witness-at-marker"] as const) await restoredSave(variant);
    }],
    ["P2 STAND-IN witness and its call site in the shipped open: a recovery marker whose acknowledgement was lost is a possible suffix after the broker is restored to before it", () => lostRecoveryMarkerRestored()],
    ["P2 STAND-IN witness and its call site in the shipped open: an outside record missing after the broker is restored to before it is a possible suffix", () => outsideSuffixRestored()],
    ["P4 a lost recovery marker acknowledgement leaves the abort owed; a lost recovery terminal acknowledgement leaves the cleanup owed (current behaviour)", async () => {
      await lostRecoveryAck(broker, account, "recovery");
      await lostRecoveryAck(broker, account, "terminal");
    }],
    ["P4 a control that took the shared berth does not stop bounded recovery; an expired close checkpoints unchanged and a fresh floor control lands", async () => {
      await sharedBerth(broker, account, false);
      await sharedBerth(broker, account, true);
    }],
  ] as const;
}
