import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { enterChannelTagWrite } from "../src/channel-tag-entry.js";
import { pinnedChannelTagAuthority } from "../src/channel-tag-policy.js";
import { recoverChannelTagEntries, type RegistrationSnapshot } from "../src/channel-tag-store.js";
import { decide, openConnection, operationId, person, pin, policyModule, reply, type Fixture, type FixtureHead } from "./_channel-tag-decision-fixture.js";
import { assignment, child, effectFixture, fact, worker } from "./channel-tag-decision-effects.js";
import { native, nativeAssurance, nativeProof } from "./channel-tag-decision-guarantee.js";
import type { HostedAuthAccount, HostedAuthFixture } from "./_hosted-auth-fixture.js";
import { neutralSave, processSaveScenario, type SaveProcessInput } from "./_channel-tag-save-process.js";
import { savedEffectCells } from "./_channel-tag-saved-effects.js";

export const eventHeader = "Cotal-Tag-Transition";

export async function retained(f: Fixture, from: number) {
  const { state } = await f.manager.streams.info(f.stream);
  assert.equal(state.first_seq, 1);
  assert.equal(state.messages, state.last_seq);
  const messages = [];
  let bytes = 0;
  let previousId: string | undefined;
  for (let seq = 1; seq <= state.last_seq; seq++) {
    const message = await f.manager.streams.getMessage(f.stream, { seq });
    assert(message && message.header);
    assert.equal(message.seq, seq);
    assert.equal(message.subject, f.subject);
    assert.equal(message.header.get("Nats-Expected-Stream"), f.stream);
    assert.equal(message.header.get("Nats-Expected-Last-Subject-Sequence"), String(seq - 1));
    if (seq > 1) assert.equal(message.header.get("Nats-Expected-Last-Msg-Id"), previousId);
    previousId = message.header.get("Nats-Msg-Id");
    assert(previousId);
    bytes += message.data.byteLength + Buffer.byteLength(message.header.toString()) + Buffer.byteLength(f.subject) + 34;
    if (seq >= from) messages.push(message);
  }
  assert.equal(bytes, state.bytes);
  return messages;
}

async function atomicSave(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const { f } = await effectFixture(broker, account, neutralSave);
  try {
    const revision = "9007199254740993", nextRevision = "9007199254740994";
    await f.editPolicy({ revision });
    const original = await f.register(person, revision);
    const before = await f.read();
    const basis = await pin(f);
    const row = { v: 1, object: { kind: "channel", id: "build" }, tag: "team:eng", writerOwner: person.id, addedBy: person, addedAt: 1000 };
    const saved = { object: row.object, owner: person.id, tag: row.tag, record: JSON.stringify(row) };
    const terminal = { kind: "stored", phase: "projected", at: 1000, predecessor: before.position + 1, revision, ceiling: "cap-2",
      savedRevision: nextRevision, assignment: saved,
      audit: { v: 1, seq: 1, op: "write", writer: person, at: 1000, before: null, after: saved },
      work: { gains: [], losses: [], controls: [], native: [], charges: { member: null, outside: null } },
    };
    const application = (id: string) => ({ kind: "reply", reply: { v: 1, id, ok: true,
      data: { mutation: "stored", enforcement: "not-required", replacement: "not-required" } } });
    let poised = false;
    const nc = f.writer.nc, request = nc.request;
    nc.request = async function(subject, data, options) {
      if (subject === f.subject && options?.headers?.get(eventHeader)?.startsWith("save:")) {
        assert.deepEqual(await f.read(), { ...before, position: before.position + 1 }, "landed marker still has zero mutation");
        poised = true;
      }
      return request.call(this, subject, data, options);
    };
    try { assert.deepEqual(await decide(f, original, basis), { kind: "stored", terminal, application: application(original.transportId) }); }
    finally { nc.request = request; }
    assert.equal(poised, true, "checked independently before native Save publish");
    const after = { position: before.position + 2, head: { ...before.head, auditSeq: 1,
      policy: { ...before.head.policy as object, revision: nextRevision, assignments: [saved] },
      registrations: { [original.key]: { ...before.head.registrations[original.key], terminal } },
    } };
    assert.deepEqual(await f.read(), after);
    const [marker, selected] = await retained(f, before.position + 1);
    assert(marker && selected);
    assert.equal(marker.header?.get(eventHeader)?.split(":").at(-1), createHash("sha256").update(selected.data).digest("hex"));
    assert.deepEqual(await f.call(person, "observe", "stored", operationId, revision), application("stored"));
    assert.deepEqual(await f.read(), after);
  } finally { await f.close(); }
}

async function withSaveProcess(input: SaveProcessInput, inspect: (message: unknown) => Promise<void>) {
  const child = fork(fileURLToPath(new URL("./channel-tag-request-join.smoke.ts", import.meta.url)), ["--save-process"], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
  const exited = once(child, "exit");
  const deadline = AbortSignal.timeout(15_000);
  const message = once(child, "message", { signal: deadline });
  child.send(input);
  try {
    const [seen] = await Promise.race([message, exited.then(([code, signal]) => { throw new Error(`Save worker exited ${code ?? signal}`); })]);
    await inspect(seen);
    if (input.mode === "recover") {
      deadline.throwIfAborted();
      assert.deepEqual(await Promise.race([exited, once(deadline, "abort").then(() => { throw deadline.reason; })]), [0, null]);
    } else {
      assert.equal(child.kill("SIGKILL"), true);
      assert.deepEqual(await exited, [null, "SIGKILL"]);
    }
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  }
}

async function processLoss(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const path = "fixture.read.build", proof = await nativeProof(native("worker", worker));
  const assurance = nativeAssurance(proof, path);
  const measured = assurance.native[0]!;
  const expectedWork = { gains: [fact(worker)], losses: [], controls: [], native: [{ profile: "worker", lineage: "worker-lineage",
    placement: "worker", generation: "g1", accepted: null, coverage: [path], outside: 0, priorShare: 0, bound: measured.bound,
    replacement: { due: 2, digest: createHash("sha256").update(JSON.stringify(proof.replacement.candidate)).digest("hex"),
      signed: measured.fit.signed, transports: measured.fit.transports }, accounting: null,
  }], charges: { member: { ...assurance.window, units: 1 }, outside: null } };
  for (const mode of ["escaped", "before-send"] as const) {
    const { f } = await effectFixture(broker, account, processSaveScenario(proof));
    const witnessFile = join(broker.dir, `save-witness-${mode}.json`);
    try {
      const genesis = await f.read();
      writeFileSync(witnessFile, JSON.stringify(f.placementAuthority.witness.snapshot()), { mode: 0o600 });
      const { created, space, incarnation } = f.openOptions;
      const coordinates = { created, space, incarnation, servers: broker.servers, signingSeed: account.auth.account.signingSeed!,
        account: account.accountPublicKey, witnessFile, native: proof };
      let end: Awaited<ReturnType<Fixture["read"]>> | undefined;
      await withSaveProcess({ ...coordinates, mode }, async message => {
        assert.deepEqual(message, { poised: mode });
        const [reg, marker, save] = await retained(f, 2);
        assert(reg && marker);
        assert.equal(reg.header?.get(eventHeader)?.split(":")[0], "registration");
        assert.equal(marker.header?.get(eventHeader)?.split(":")[0], "prepare-save");
        assert.deepEqual(marker.json(), reg.json());
        assert.deepEqual((marker.json() as { policy: unknown }).policy, genesis.head.policy);
        const head = reg.json<FixtureHead>();
        if (mode === "before-send") {
          assert.equal(save, undefined);
          assert.deepEqual(await f.read(), { position: marker.seq, head });
        } else {
          assert(save);
          assert.equal(save.header?.get(eventHeader)?.split(":")[0], "save");
          assert.equal(marker.header?.get(eventHeader)?.split(":").at(-1), createHash("sha256").update(save.data).digest("hex"));
          const [key] = Object.keys(head.registrations);
          assert(key);
          const object = { kind: "channel", id: "build" } as const, tag = "team:eng";
          const saved = { object, owner: person.id, tag, record: JSON.stringify({ v: 1, object, tag,
            writerOwner: person.id, addedBy: person, addedAt: 1000 }) };
          const terminal = { kind: "stored", phase: "projected", revision: "7", savedRevision: "8", at: 1000,
            predecessor: marker.seq, ceiling: "cap-2", assignment: saved,
            audit: { v: 1, seq: 1, op: "write", writer: person, at: 1000, before: null, after: saved }, work: expectedWork,
          };
          const expected = { ...head, auditSeq: 1, policy: { ...head.policy as object, revision: "8", assignments: [saved] },
            registrations: { [key]: { ...head.registrations[key], terminal } } };
          assert.deepEqual(save.json(), expected);
          assert.deepEqual(await f.read(), { position: save.seq, head: expected });
        }
        end = await f.read();
      });
      assert.deepEqual(await f.read(), end);
      if (mode === "escaped") {
        await withSaveProcess({ ...coordinates, mode: "recover", advanceAfterRecovery: true }, async message => {
          assert.deepEqual(message, { advanced: true });
          assert(end);
          const next = { position: end.position + 1, head: { ...end.head, fence: end.head.fence + 1 } };
          assert.deepEqual(await f.read(), next);
          end = next;
        });
      }
      await withSaveProcess({ ...coordinates, mode: "recover" }, async message => {
        if (mode === "before-send") {
          assert.match(String((message as { error?: string }).error), /checkpoint cannot prove current history/);
        } else {
          assert.deepEqual(message, { recovery: "reconciled", seen: { kind: "reply", reply: { v: 1, id: "recover", ok: true,
            data: { mutation: "stored", enforcement: "not-required", replacement: "pending" } } } });
        }
        assert.deepEqual(await f.read(), end, "recovery cannot append a second Save or guess absence");
        if (mode === "escaped") {
          const saves = (await retained(f, 2)).filter(entry => entry.header?.get(eventHeader)?.startsWith("save:"));
          assert.equal(saves.length, 1);
        }
      });
    } finally { await f.close(); }
  }
}

async function saveAcceptance(broker: HostedAuthFixture, account: HostedAuthAccount) {
  for (const variant of ["grant", "expiry", "marker-ack", "capacity"] as const) {
    const tag = `${"a".repeat(64)}:${"b".repeat(64)}`;
    const { f } = await effectFixture(broker, account, variant === "capacity" ? {
      ...neutralSave, rules: [{ id: "01", record: neutralSave.rules[0].record.replace("team:eng", tag) }],
    } : neutralSave, variant === "capacity" ? { maxHeadBytes: 6002 } : undefined);
    try {
      const original = await f.register(person, "7", variant === "capacity" ? tag : undefined);
      const before = await f.read();
      const basis = await pin(f);
      const nc = f.writer.nc, request = nc.request;
      let sends = 0;
      f.placementAuthority.beforeAccept = async cut => {
        if (cut.kind !== "save") return;
        if (variant === "grant") f.placementAuthority.terminalAllowed = false;
        if (variant === "expiry") f.placementAuthority.setTime(1100);
      };
      nc.request = async function(subject, data, options) {
        const transition = options?.headers?.get(eventHeader)?.split(":", 1)[0];
        if (subject === f.subject && transition === "save") sends++;
        const ack = await request.call(this, subject, data, options);
        if (subject === f.subject && transition === "prepare-save" && variant === "marker-ack") throw new Error("withheld actual Save-marker acknowledgement");
        return ack;
      };
      try {
        if (variant === "capacity") {
          const terminal = { kind: "stop", reason: "K", phase: "projected", revision: "7", ceiling: "cap-2", at: before.head.now,
            predecessor: before.position + 1 };
          assert.deepEqual(await decide(f, original, basis), { kind: "stopped", reason: "K", terminal, application: reply(original.transportId, "K") });
          assert.deepEqual(await f.read(), { position: before.position + 2, head: { ...before.head, registrations: {
            [original.key]: { ...before.head.registrations[original.key], terminal },
          } } });
        } else {
          assert.deepEqual(await decide(f, original, basis), { kind: "unresolved", application: reply(original.transportId, "U") });
          assert.deepEqual(await f.read(), { ...before, position: before.position + 1 });
        }
        assert.equal(sends, 0);
      } finally { nc.request = request; }
    } finally { await f.close(); }
  }
}

async function saveSuccessor(broker: HostedAuthFixture, account: HostedAuthAccount, gap: boolean) {
  const { f } = await effectFixture(broker, account, neutralSave);
  try {
    assert(policyModule);
    const original = await f.register(person, "7");
    const before = await f.read(), basis = await pin(f);
    assert(basis);
    const privateBinding = pinnedChannelTagAuthority(basis);
    assert(privateBinding?.inspectSaveAttempt);
    const other = await policyModule.openChannelTagPolicyStore({ ...f.openOptions, ...f.inspector });
    const nc = f.writer.nc, request = nc.request;
    let marker: RegistrationSnapshot | undefined;
    let nativeConflict: unknown;
    f.placementAuthority.beforeAccept = async cut => { if (cut.kind === "save") marker = await other.read(); };
    nc.request = async function(subject, data, options) {
      if (subject !== f.subject || !options?.headers?.get(eventHeader)?.startsWith("save:")) return request.call(this, subject, data, options);
      assert(marker);
      assert.equal(marker.revision, before.position + 1);
      assert.equal(await other.append(marker, { ...marker.head, fence: marker.head.fence + 1 }), "landed");
      try {
        const reply = await request.call(this, subject, data, options);
        nativeConflict = reply.json();
        return reply;
      }
      catch (error) { nativeConflict = error; throw error; }
    };
    try { assert.deepEqual(await decide(f, original, basis), { kind: "unresolved", application: { kind: "silent" } }); }
    finally { nc.request = request; }
    assert.match(nativeConflict instanceof Error ? nativeConflict.message : JSON.stringify(nativeConflict ?? null),
      /wrong last (sequence|msg)/i, "physical CAS lost on the broker");
    const after = { position: before.position + 2, head: { ...before.head, fence: before.head.fence + 1 } };
    assert.deepEqual(await f.read(), after);
    const ticket = f.abandoned[0]!;
    if (gap) {
      let skipped = false;
      nc.request = function(subject, data, options) {
        if (subject !== `$JS.API.STREAM.MSG.GET.${f.stream}` || !(data instanceof Uint8Array)
          || JSON.parse(Buffer.from(data).toString()).seq !== before.position + 1) return request.call(this, subject, data, options);
        skipped = true;
        return request.call(this, subject, Buffer.from(JSON.stringify({ seq: before.position + 2 })), options);
      };
      try { await assert.rejects(() => privateBinding.inspectSaveAttempt!(ticket), /invalid retained history transition/); }
      finally { nc.request = request; }
      assert.equal(skipped, true);
    } else {
      assert.equal(await privateBinding.inspectSaveAttempt(ticket), "excluded");
      await assert.rejects(() => decide(f, original, basis), /ChannelTagDecisionRelinquished/);
      assert.deepEqual(await f.call(person, "observe", "after-collision", operationId, "7"), reply("after-collision", "U"));
    }
    assert.deepEqual(await f.read(), after, "neither narrow evidence result selects a different terminal");
  } finally { await f.close(); }
}

async function quietSave(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const duplicateWindow = 120_000_000;
  const { f } = await effectFixture(broker, account, neutralSave, { duplicateWindow });
  try {
    assert(policyModule);
    const original = await f.register(person, "7");
    const before = await f.read(), basis = await pin(f);
    const savedConfig = (await f.manager.streams.info(f.stream)).config;
    assert.equal(savedConfig.duplicate_window, duplicateWindow);
    const nc = f.writer.nc, request = nc.request;
    let attempts = 0;
    nc.request = function(subject, data, options) {
      if (subject !== f.subject || !options?.headers?.get(eventHeader)?.startsWith("save:")) return request.call(this, subject, data, options);
      attempts++;
      throw new Error("transport could not prove dispatch");
    };
    try { assert.deepEqual(await decide(f, original, basis), { kind: "unresolved", application: { kind: "silent" } }); }
    finally { nc.request = request; }
    assert.equal(attempts, 1);
    const prepared = { ...before, position: before.position + 1 };
    assert.deepEqual(await f.read(), prepared);
    const start = process.hrtime.bigint();
    await delay(2 * duplicateWindow / 1_000_000);
    assert(process.hrtime.bigint() - start > BigInt(duplicateWindow));
    const replacement = await openConnection(broker, account);
    try {
      const options = { ...f.openOptions, ...replacement };
      await assert.rejects(() => policyModule!.openChannelTagPolicyStore(options), /checkpoint cannot prove current history/);
      assert.equal(await recoverChannelTagEntries(f.authority.store, f.abandoned[0]!), "owed");
      assert.deepEqual(await f.read(), prepared);
      // STAND-IN: only the intact-prefix drain certificate makes this attempt eligible for fenced A.
      f.placementAuthority.witness.certifyDrained(prepared.position + 1, f.placementAuthority.read()!.epoch);
      const reopened = await policyModule.openChannelTagPolicyStore(options);
      // Changed: recovery no longer initiates a new cleanup append (no supported acceptance-bound proof in this revision); the earlier healthy dispatch remains historical evidence for the pre-dispatch guard.
      assert.equal(await recoverChannelTagEntries(reopened, f.abandoned[0]!), "owed");
      const terminal = { kind: "stop", reason: "A", phase: "before-target", revision: "7",
        at: before.head.now, predecessor: prepared.position + 1 };
      assert.deepEqual(await f.read(), { position: prepared.position + 2, head: { ...before.head, fence: before.head.fence + 1,
        registrations: { [original.key]: { ...before.head.registrations[original.key], terminal } },
      } });
    } finally { await replacement.nc.close(); }
  } finally { await f.close(); }
}

async function saveRetention(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const object = { kind: "channel", id: "build" } as const;
  const legacy = assignment(object, "team:eng", child, person.id, 850, true);
  const { f } = await effectFixture(broker, account, { ...neutralSave, assignments: [legacy], retirement: true, childOwner: person.id });
  try {
    assert(policyModule);
    const first = await f.register(person, "7");
    const firstBefore = await f.read();
    const firstResult = await decide(f, first, await pin(f));
    assert.equal(firstResult.kind, "stored");
    const firstAfter = await f.read();
    const terminal = firstAfter.head.registrations[first.key]?.terminal;
    assert(terminal?.kind === "stored");
    const firstRow = { v: 1, object, tag: "team:eng", writerOwner: person.id, addedBy: person, addedAt: 850 };
    const saved = { object, owner: person.id, tag: firstRow.tag, record: JSON.stringify(firstRow) };
    assert.deepEqual(terminal, { kind: "stored", phase: "projected", at: 1000, predecessor: firstBefore.position + 1,
      revision: "7", ceiling: "cap-2", savedRevision: "8", assignment: saved,
      audit: { v: 1, seq: 1, op: "write", writer: person, at: 1000, before: legacy, after: saved },
      work: { gains: [], losses: [], controls: [], native: [], charges: { member: null, outside: null } },
    });
    assert.deepEqual(firstAfter, { position: firstBefore.position + 2, head: { ...firstBefore.head, auditSeq: 1,
      policy: { ...firstBefore.head.policy as object, revision: "8", assignments: [saved] },
      registrations: { [first.key]: { ...firstBefore.head.registrations[first.key], terminal } },
    } });
    const originalRecord = await f.manager.streams.getMessage(f.stream, { seq: firstAfter.position });
    assert(originalRecord);
    // This later ordered fixture rule edit enables a second operation without changing the saved receipt.
    const tag = "team:ops";
    await f.editPolicy({ revision: "9", rules: [{ id: "01", record: neutralSave.rules[0].record.replace("team:eng", tag) }] });
    const nextId = operationId.replace(/1$/, "2");
    const next = await f.register(person, "9", tag, nextId);
    const secondBefore = await f.read();
    const secondResult = await decide(f, next, await pin(f));
    assert.equal(secondResult.kind, "stored");
    const after = await f.read();
    const second = after.head.registrations[next.key]?.terminal;
    assert(second?.kind === "stored");
    const secondSaved = { object, owner: person.id, tag, record: JSON.stringify({ ...firstRow, tag, addedAt: 1000 }) };
    assert.deepEqual(second, { ...terminal, revision: "9", savedRevision: "10", predecessor: secondBefore.position + 1,
      assignment: secondSaved, audit: { ...terminal.audit, seq: 2, before: null, after: secondSaved } });
    assert.deepEqual(after, { position: secondBefore.position + 2, head: { ...secondBefore.head, auditSeq: 2,
      policy: { ...secondBefore.head.policy as object, revision: "10", assignments: [saved, secondSaved] },
      registrations: { ...secondBefore.head.registrations, [next.key]: { ...secondBefore.head.registrations[next.key], terminal: second } },
    } });
    assert.deepEqual((await f.manager.streams.getMessage(f.stream, { seq: firstAfter.position }))?.data, originalRecord.data);
    const reopened = await policyModule.openChannelTagPolicyStore({ ...f.openOptions, ...f.inspector });
    f.authority.store = reopened;
    assert.deepEqual(await f.call(person, "observe", "original", operationId, "7"), { kind: "reply", reply: { v: 1, id: "original", ok: true,
      data: { mutation: "stored", enforcement: "not-required", replacement: "not-required" } } });
    assert.deepEqual(await f.read(), after);
    assert.deepEqual((await f.manager.streams.list().next()).map(info => info.config.name), [f.auditStream, f.stream].sort());
  } finally { await f.close(); }
}

async function retainedExclusion(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const { f } = await effectFixture(broker, account, neutralSave);
  try {
    assert(policyModule);
    const first = await f.register(person, "7");
    const firstBasis = await pin(f);
    assert(firstBasis);
    // A competing native control moves the predecessor; the old owner is withheld from recovery.
    const other = await policyModule.openChannelTagPolicyStore({ ...f.openOptions, ...f.inspector });
    const { nc } = f.writer, request = nc.request;
    let prepared: RegistrationSnapshot | undefined;
    f.placementAuthority.beforeAccept = async cut => { if (cut.kind === "save") prepared = await other.read(); };
    nc.request = async function(subject, data, options) {
      if (subject === f.subject && options?.headers?.get(eventHeader)?.startsWith("save:")) {
        assert(prepared);
        assert.equal(await other.append(prepared, { ...prepared.head, fence: prepared.head.fence + 1 }), "landed");
      }
      return request.call(this, subject, data, options);
    };
    try { assert.deepEqual(await decide(f, first, firstBasis), { kind: "unresolved", application: { kind: "silent" } }); }
    finally { nc.request = request; f.placementAuthority.beforeAccept = undefined; }
    const ticket = f.abandoned[0]!;
    const firstMarker = await f.manager.streams.getMessage(f.stream, { seq: prepared!.revision });
    const firstRow = (await f.read()).head.registrations[first.key];
    assert(firstRow && !firstRow.terminal && firstMarker);
    assert.equal(await pinnedChannelTagAuthority(firstBasis)?.inspectSaveAttempt?.(ticket), "excluded");
    const owner = "fixture-successor";
    const successorStore = await policyModule.openChannelTagPolicyStore({ ...f.openOptions, ...f.inspector,
      withExclusiveSelection: run => run(() => owner) });
    const successorAuthority = { ...f.authority, owner, store: successorStore };
    const secondId = operationId.replace(/1$/, "2");
    const second = await enterChannelTagWrite(successorAuthority, { requester: person, transportId: "successor",
      raw: Buffer.from(JSON.stringify({ form: "submit", operationId: secondId, channel: "build", tag: "team:eng", expectedRevision: "7" })) });
    assert.equal(second.kind, "registered");
    const before = await f.read();
    assert.deepEqual(before.head.registrations[first.key], firstRow);
    const result = await decide(f, second, await policyModule.pinChannelTagSpace(successorStore));
    assert.equal(result.kind, "stored");
    const after = await f.read();
    const object = { kind: "channel", id: "build" } as const, tag = "team:eng";
    const saved = { object, owner: person.id, tag, record: JSON.stringify({ v: 1, object, tag,
      writerOwner: person.id, addedBy: person, addedAt: 1000 }) };
    const terminal = { kind: "stored", phase: "projected", revision: "7", savedRevision: "8", at: before.head.now,
      predecessor: before.position + 1, ceiling: "cap-2", assignment: saved,
      audit: { v: 1, seq: 1, op: "write", writer: person, at: before.head.now, before: null, after: saved },
      work: { gains: [], losses: [], controls: [], native: [], charges: { member: null, outside: null } },
    };
    assert.deepEqual(result, { kind: "stored", terminal, application: { kind: "reply", reply: { v: 1, id: "successor", ok: true,
      data: { mutation: "stored", enforcement: "not-required", replacement: "not-required" } } } });
    assert.deepEqual(after, { position: before.position + 2, head: { ...before.head, auditSeq: 1,
      policy: { ...before.head.policy as object, revision: "8", assignments: [saved] },
      registrations: { ...before.head.registrations, [second.key]: { ...before.head.registrations[second.key], terminal } },
    } });
    assert.deepEqual((await f.manager.streams.getMessage(f.stream, { seq: firstMarker.seq }))?.data, firstMarker.data);
    assert.equal(await pinnedChannelTagAuthority(firstBasis)?.inspectSaveAttempt?.(ticket), "excluded");
    assert.deepEqual(await f.call(person, "observe", "original-excluded", operationId, "7"), reply("original-excluded", "U"));
    assert.deepEqual(await f.read(), after);
    assert.deepEqual((await f.manager.streams.list().next()).map(info => info.config.name), [f.auditStream, f.stream].sort());
  } finally { await f.close(); }
}

async function saveRelease(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const { f } = await effectFixture(broker, account, neutralSave);
  try {
    const original = await f.register(person, "7");
    const before = await f.read(), basis = await pin(f);
    f.beforeHandoff(() => { f.placementAuthority.witness.refuseReads = true; });
    const result = await decide(f, original, basis);
    assert.deepEqual(result, { kind: "unresolved", application: { kind: "silent" } });
    const after = await f.read();
    assert.equal(after.position, before.position + 2);
    const terminal = after.head.registrations[original.key]?.terminal;
    assert(terminal?.kind === "stored");
    const [marker, selected] = await retained(f, before.position + 1);
    assert(marker && selected);
    assert.equal(marker.header?.get(eventHeader)?.split(":").at(-1), createHash("sha256").update(selected.data).digest("hex"));
    await assert.rejects(() => f.call(person, "observe", "unproved", operationId, "7"), /checkpoint cannot prove current history/);
    f.placementAuthority.witness.refuseReads = false;
    assert.deepEqual(await f.call(person, "observe", "proved", operationId, "7"), { kind: "reply", reply: { v: 1, id: "proved", ok: true,
      data: { mutation: "stored", enforcement: "not-required", replacement: "not-required" } } });
    assert.deepEqual(await f.read(), after);
  } finally { await f.close(); }
}

async function malformedSave(broker: HostedAuthFixture, account: HostedAuthAccount, corruption: "body" | "predecessor" | "lineage") {
  const { f } = await effectFixture(broker, account, neutralSave);
  try {
    assert(policyModule);
    const original = await f.register(person, "7");
    const before = await f.read(), basis = await pin(f);
    const nc = f.writer.nc, request = nc.request;
    let attempted = false;
    nc.request = async function(subject, data, options) {
      const header = options?.headers;
      if (subject !== f.subject || !header?.get(eventHeader)?.startsWith("save:")) return request.call(this, subject, data, options);
      attempted = true;
      if (corruption === "predecessor") header.set("Nats-Expected-Last-Msg-Id", `${f.openOptions.incarnation}:${randomUUID()}`);
      if (corruption === "lineage") header.set("Nats-Msg-Id", `${randomUUID()}:${randomUUID()}`);
      if (corruption === "body") {
        assert(data instanceof Uint8Array);
        const body = Buffer.from(data).toString();
        const changed = body.replace('"auditSeq":1', '"auditSeq":2');
        assert.notEqual(changed, body);
        return request.call(this, subject, Buffer.from(changed), options);
      }
      return request.call(this, subject, data, options);
    };
    try { assert.deepEqual(await decide(f, original, basis), { kind: "unresolved",
      application: { kind: "silent" } }); }
    finally { nc.request = request; }
    assert(attempted);
    const after = await f.read();
    if (corruption === "predecessor") {
      assert.deepEqual(after, { ...before, position: before.position + 1 });
    } else {
      assert.equal(after.position, before.position + 2);
      await assert.rejects(() => policyModule!.openChannelTagPolicyStore({ ...f.openOptions, ...f.inspector }), /invalid retained history transition/);
    }
    assert.equal(await recoverChannelTagEntries(f.authority.store, f.abandoned[0]!), "owed");
    assert.deepEqual(await f.read(), after);
  } finally { await f.close(); }
}

export function savedRequestCells(broker: HostedAuthFixture, account: HostedAuthAccount) {
  return [
    ["J05 atomic Save lands assignment, exact decimal revision, audit and zero-charge receipt together", () => atomicSave(broker, account)],
    ["J11 process loss after native Save and before send", () => processLoss(broker, account)],
    ["J05 fitted refusal and J11 revoked, expired or unacknowledged Save preparation", () => saveAcceptance(broker, account)],
    ["J12 a real Save CAS collision is unresolved; verified competing successor excludes only that CAS", () => saveSuccessor(broker, account, false)],
    ["J12 a gapped Save read refuses before establishing exclusion", () => saveSuccessor(broker, account, true)],
    ["J13 a quiet Save remains unresolved beyond dedup until independent drain proof", () => quietSave(broker, account)],
    ["J16 a later Save retains the exact legacy takeover audit and original receipt", () => saveRetention(broker, account)],
    ["J16 a later Save retains the original unresolved registration and scoped exclusion", () => retainedExclusion(broker, account)],
    ["A landed Save waits for a verified C10 release cut", () => saveRelease(broker, account)],
    ["J12 wrong terminal digest, predecessor or lineage cannot prove Save", async () => {
      for (const corruption of ["body", "predecessor", "lineage"] as const) await malformedSave(broker, account, corruption);
    }],
    ...savedEffectCells.map(([name, run]) => [name, () => run(broker, account)] as const),
  ] as const;
}
