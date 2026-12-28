/**
 * Group D through the door: the enrollment commit, driven by posting to stock's own `handleVerifyManagedAgentEnrollment`
 * (service-manager-routes.ts) over a loopback socket in this process. The rig's `door()` wires the handler's context to the plane's
 * own managed-agent members over the deps the rig already builds, with the real dir, handoff store and issuer session. The only
 * stand-in is the rig's observation of the spawn, which is how the base rig runs its attested write cells.
 *
 * Contract the build conforms to: `managedAgentAuthority` answers a member `commitManagedAgentEnrollment(args: AttestedWriteArgs)`
 * that returns the write's own result and throws the write's own refusal, and `ManagedAgentDeps` gains `claimUid`. The context
 * carries that member under the same name, and the door calls it for a body that carries `commit`.
 *
 * At the base the door answers a body with `commit` as 400 `unknown field "commit"`, so every cell here is red on that sentence.
 * The function-level pins for the same behaviour are D2f to D6f and D16f in managed-attested-write.cells.ts.
 */
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { commitAcl, contractDigest, eventChannel, managedRetirementOpId, mintLifecycleUid, narrowGrantedReads, openAclRegistry, readAcl } from "@cotal-ai/core";
import { findManagedActor, grantActor, grantManagedActor, ledgerRowFilename, loadActorLedger, managedActorLedgerDir, narrowAttestedManagedChild, newActorToken, restoreAttestedManagedChannels, revokeActor, StoredGrantChanged, withManagedGrantTransaction } from "../src/ledger.js";
import { captureGrantOccurrence, recordParentAdmission } from "../src/managed-parent-admission.js";
import { childHandoffWasConsumed } from "../src/managed-child-handoff.js";
import { tryReserveUid } from "../src/lifecycle-registry.js";
import {
  INSTANCE, PARENT_ACL, PARENT_SCOPE, inner, must, precondition, recordingKv, refuses, reservationBytes, same, untouched,
  type Cell, type DoorAnswer, type Narrower, type Rig, type Started,
} from "./managed-attested-write.cells.js";

const commitBody = (r: Rig, request: Started["request"], uid: string, narrower?: unknown) =>
  ({ owner: r.owner, request, commit: { lifecycleUid: uid, ...(narrower !== undefined ? { narrower } : {}) } });

/** The state a refusal carries, read from the body. */
const stateOf = (answer: DoorAnswer): Record<string, unknown> | undefined => {
  const state = answer.body.state;
  return state !== null && typeof state === "object" ? state as Record<string, unknown> : undefined;
};

/** The door answered the commit and refused it: any 4xx, but not the base door's 400 for the unknown field. */
const refusedByWrite = (answer: DoorAnswer, status?: number): void =>
  must(answer.status >= 400 && answer.status !== 400 && (status === undefined || answer.status === status), `answered ${answer.status} ${JSON.stringify(answer.body.error)}, not a refusal by the commit${status !== undefined ? ` (${status})` : ""}`);

const answered = (answer: DoorAnswer): void =>
  must(answer.status === 200 && answer.body.committed === true, `answered ${answer.status} ${JSON.stringify(answer.body.error ?? answer.body)}, not a committed 200`);

/** The steps a call reports for itself; `found` reports what the call found in place. */
const callSteps = ["observationTaken", "handoffPrepared", "handoffAdmitted", "handoffReleased", "uidClaimed", "handoffConsumed", "rowWritten", "pinWritten"] as const;

const pinFile = (r: Rig, actor: string): string => join(r.dir, "parent-evidence", `grant.${contractDigest([r.owner, actor]).slice(7)}.json`);

/** What `CommitRefusal` in host.openapi.json says a refused commit's body is: exactly error, code and state, the state being the eight call steps and `found`, each a StepState, and nothing else. */
const STEP_STATES: readonly unknown[] = [true, false, "unknown"];
const keysOf = (value: object): string => Object.keys(value).sort().join(",");
function commitRefusalProblem(body: Record<string, unknown>): string | undefined {
  if (keysOf(body) !== "code,error,state") return `the body carries the keys ${keysOf(body)}, not code,error,state`;
  if (typeof body.error !== "string" || body.error === "" || typeof body.code !== "string") return "error or code is not a string";
  const state = stateOf({ status: 0, body });
  if (state === undefined || keysOf(state) !== [...callSteps, "found"].sort().join(",")) return `state is not the attempt state: ${JSON.stringify(body.state)}`;
  const found = state.found;
  if (found === null || typeof found !== "object" || keysOf(found) !== "handoffConsumed,rowHeld") return `state.found is not { rowHeld, handoffConsumed }: ${JSON.stringify(found)}`;
  const steps: unknown[] = [...callSteps.map(step => state[step]), ...Object.values(found)];
  return steps.every(step => STEP_STATES.includes(step)) ? undefined : `a step is not true, false or "unknown": ${JSON.stringify(state)}`;
}
const matchesCommitRefusal = (...answers: DoorAnswer[]): void => {
  for (const answer of answers) must(commitRefusalProblem(answer.body) === undefined, `${answer.status}: ${commitRefusalProblem(answer.body)}`);
};

/** The node of host.openapi.json at a path of keys, or undefined when any key is absent. */
const openapi: unknown = JSON.parse(readFileSync(new URL("../host.openapi.json", import.meta.url), "utf8"));
const at = (...path: string[]): unknown => path.reduce<unknown>((node, key) => node !== null && typeof node === "object" ? (node as Record<string, unknown>)[key] : undefined, openapi);
const VERIFY = "/manager-service-authority/verify-enrollment";
const refOf = (schema: string) => ({ $ref: `#/components/schemas/${schema}` });

/** Every step this call took is definite and none was taken: a refusal before anything was claimed, consumed or written. */
const nothingTaken = (answer: DoorAnswer): void => {
  const state = stateOf(answer);
  must(state !== undefined && callSteps.every(step => state[step] === false), JSON.stringify(state));
};

export function managedAttestedDoorCells(r: Rig): Cell[] {
  const fresh = async (over: Parameters<Rig["start"]>[1] = {}) => { const parent = r.parent(), s = await r.start(parent, over); return { parent, s, uid: mintLifecycleUid() }; };
  return [
    { id: "D-managed-starter", label: "a hosted request without a spawn uses its manager as starter; an attested write needs a served spawn", run: async () => {
      // grantActor and grantManagedActor are operator writes. These requests are from the signed-in, non-admin manager actor.
      const channel = eventChannel({ owner: `u_${"z".repeat(26)}`, actor: "speaker" });
      const parent = r.parent({ allowSubscribe: ["events.>"] });
      const target = { subscribe: [], allowSubscribe: [channel], allowPublish: [] };
      const noSpawn = await r.start(parent, { served: false, target });
      const uid = mintLifecycleUid();
      const refused = await r.door(commitBody(r, noSpawn.request, uid));
      must(refused.status === 412 && String(refused.body.error).includes("needs a served spawn"), JSON.stringify(refused));
      await untouched(r, noSpawn, uid);

      const manager = grantActor(r.dir, { owner: r.owner, actor: noSpawn.request.actor, scope: ["supervise", ...PARENT_SCOPE],
        allowSubscribe: [...PARENT_ACL, "events.>"], allowPublish: PARENT_ACL });
      await r.enroll(noSpawn.request);
      must(findManagedActor(r.dir, r.owner, noSpawn.actor)?.parent === `${r.owner}.${manager.actor}`, "hosted enrollment did not store its manager as starter");
      const served = await r.start(parent, { target });
      answered(await r.door(commitBody(r, served.request, mintLifecycleUid())));
      must(findManagedActor(r.dir, r.owner, served.actor)?.parent === `${r.owner}.${parent.actor}`, "attested enrollment did not store the observed starter");
    } },
    ...(["own-event", "admin", "legacy"] as const).map(mode => ({ id: `D19-${mode}`, label: `restore channels under the native ${mode} delegation rules`, run: async () => {
      const actor = r.name();
      let parent = r.parent(mode === "admin" ? { scope: ["admin"], allowSubscribe: [], allowPublish: [] }
        : mode === "legacy" ? { allowSubscribe: ["general", "chan.a", "ext.>"] } : {});
      if (mode === "own-event") parent = grantActor(r.dir, { ...parent, allowPublish: ["general", "chan.a", eventChannel(parent)] });
      const s = await r.start(parent, { actor, target: {
        subscribe: [], allowSubscribe: ["general", "chan.a", ...(mode === "legacy" ? ["ext.>"] : [])],
        allowPublish: ["general", "chan.a", ...(mode === "own-event" ? [eventChannel({ owner: r.owner, actor })] : [])],
      } });
      const uid = mintLifecycleUid(), target = { owner: r.owner, actor, lifecycleUid: uid };
      answered(await r.door(commitBody(r, s.request, uid)));
      const held = findManagedActor(r.dir, r.owner, actor)!;
      const cut = narrowAttestedManagedChild(r.dir, target, held, { allowSubscribe: ["general", ...(mode === "legacy" ? ["ext.>"] : [])] });
      const restored = restoreAttestedManagedChannels(r.dir, target, cut, { allowSubscribe: held.allowSubscribe }, false);
      must(same(restored.allowSubscribe, held.allowSubscribe) && same(restored.allowPublish, held.allowPublish), "restore did not preserve the admitted channel lists");
    } })),
    { id: "D19-split", label: "a legacy admission ceiling cannot restore a plugin channel under a chat wildcard once the route is on", run: async () => {
      const parent = r.parent({ allowSubscribe: [">"] });
      const plugin = "ext.slack.room";
      const s = await r.start(parent, { target: { allowSubscribe: ["general", plugin] } });
      const uid = mintLifecycleUid(), target = { owner: r.owner, actor: s.actor, lifecycleUid: uid };
      answered(await r.door(commitBody(r, s.request, uid)));
      const cut = narrowAttestedManagedChild(r.dir, target, findManagedActor(r.dir, r.owner, s.actor)!, { allowSubscribe: ["general"] });
      const bytes = r.rowBytes(s.actor);
      await refuses(async () => restoreAttestedManagedChannels(r.dir, target, cut, { allowSubscribe: ["general", plugin] }, true));
      must(r.rowBytes(s.actor) === bytes, "a chat wildcard restored plugin access with the route on");
      const restored = restoreAttestedManagedChannels(r.dir, target, cut, { allowSubscribe: ["general", plugin] }, false);
      must(restored.allowSubscribe.includes(plugin), "the legacy route did not recognize the same channel as chat");
    } },
    { id: "D19-retire", label: "retirement prepares exact recovery of a copied restricted grant", run: async () => {
      const { s, uid } = await fresh();
      const target = { owner: r.owner, actor: s.actor, lifecycleUid: uid };
      answered(await r.door(commitBody(r, s.request, uid)));
      const row = findManagedActor(r.dir, r.owner, s.actor)!;
      const cut = narrowAttestedManagedChild(r.dir, target, row, { allowSubscribe: ["general"] });
      const copy = mkdtempSync(join(r.dir, "copy-"));
      try {
        // Copy only the grant under test and its pin; other cells share the rig ledger.
        const rowFile = ledgerRowFilename(r.owner, s.actor);
        mkdirSync(managedActorLedgerDir(copy), { mode: 0o700 });
        mkdirSync(join(copy, "parent-evidence"), { mode: 0o700 });
        cpSync(join(managedActorLedgerDir(r.dir), rowFile), join(managedActorLedgerDir(copy), rowFile));
        cpSync(pinFile(r, s.actor), join(copy, "parent-evidence", basename(pinFile(r, s.actor))));
        await refuses(async () => loadActorLedger(copy));
        await refuses(async () => findManagedActor(copy, r.owner, s.actor));
        let footprint = 0;
        const { spawn: _spawn, ...manager } = s.request;
        const request = { ...manager, kind: "manager-managed-agent-prepare-retirement", target, opId: managedRetirementOpId(uid) };
        const deprovision = async (owner: string, actor: string, lifecycleUid: string, channels: string[]) => {
          must(same({ owner, actor, lifecycleUid }, target) && same(channels, cut.allowSubscribe), "the retirement prepared another footprint");
          footprint++;
        };
        const wrongUid = mintLifecycleUid();
        await r.prepareRetirement(copy, { ...request, target: { ...target, lifecycleUid: wrongUid }, opId: managedRetirementOpId(wrongUid) }, deprovision);
        must(footprint === 0, "a different lifecycle triggered footprint removal");
        await refuses(async () => loadActorLedger(copy));
        const answer = await r.prepareRetirement(copy, request, deprovision);
        must(footprint === 1 && (answer as { prepared?: boolean }).prepared === true, "retirement was not prepared");
        must(loadActorLedger(copy).every(({ actor }) => actor !== s.actor) && same(findManagedActor(r.dir, r.owner, s.actor), cut), "listing did not recover or the source was changed");
        rmSync(pinFile(r, s.actor));
        await refuses(async () => findManagedActor(r.dir, r.owner, s.actor));
        await r.prepareRetirement(r.dir, request, deprovision);
        must(footprint === 2 && findManagedActor(r.dir, r.owner, s.actor) === undefined, "the normal door did not retire the row after pin loss");
      } finally { rmSync(copy, { recursive: true, force: true }); }
    } },
    { id: "D19", label: "a trusted host can give back channels within both ceilings, without restoring tags", run: async () => {
      const { parent, s, uid } = await fresh({ target: { capabilities: ["run", "tags"] } });
      const body = commitBody(r, s.request, uid);
      answered(await r.door(body));
      const held = findManagedActor(r.dir, r.owner, s.actor);
      if (!held?.originalDelegation) throw new Error("fixture did not enroll an attested agent");
      const target = { owner: r.owner, actor: s.actor, lifecycleUid: uid };
      const cut = narrowAttestedManagedChild(r.dir, target, held, { scope: ["run"], allowSubscribe: ["general"], allowPublish: ["general"] });
      const bytes = r.rowBytes(s.actor);
      await inner("D19", 9, [
        ["a channel outside the original ceiling is refused", async () => { await refuses(async () => restoreAttestedManagedChannels(r.dir, target, cut, { allowSubscribe: ["general", "chan.b"] }, false)); }],
        ["widening mixed with a cut is refused", async () => { await refuses(async () => restoreAttestedManagedChannels(r.dir, target, cut, { allowSubscribe: ["general", "chan.a"], allowPublish: [] }, false)); }],
        ["putting tags back through channel restoration is refused", async () => { await refuses(async () => restoreAttestedManagedChannels(r.dir, target, cut, { scope: ["run", "tags"] } as never, false)); }],
        ["the pre-cut expected row is stale", async () => must((await refuses(async () => restoreAttestedManagedChannels(r.dir, target, held, {}, false))) instanceof StoredGrantChanged, "stale expected grant was accepted")],
        ["a different lifecycle is refused and none of these calls wrote", async () => must((await refuses(async () => restoreAttestedManagedChannels(r.dir, { ...target, lifecycleUid: mintLifecycleUid() }, cut, {}, false))) instanceof StoredGrantChanged && r.rowBytes(s.actor) === bytes, "wrong lifecycle or a refusal changed storage")],
        ["an inherited role or channel list cannot change the stored grant", () => {
          const channels = Object.create({ role: null, allowPublish: held.allowPublish }) as { allowPublish?: string[] };
          const restored = restoreAttestedManagedChannels(r.dir, target, cut, channels, false);
          must(restored.role === cut.role && same(restored.allowPublish, cut.allowPublish) && r.rowBytes(s.actor) === bytes, "inherited fields changed the grant");
        }],
        ["channel restoration keeps the exact edge, lifecycle and narrowed scope", () => {
          const restored = restoreAttestedManagedChannels(r.dir, target, cut, { allowSubscribe: held.allowSubscribe, allowPublish: held.allowPublish }, false);
          must(same(restored.allowSubscribe, held.allowSubscribe) && same(restored.allowPublish, held.allowPublish) && same(restored.scope, ["run"]) && same(restored.originalDelegation, held.originalDelegation) && restored.lifecycleUid === uid, "restore changed more than channels");
        }],
        ["an enrollment replay sees restored channels but does not restore tags", async () => {
          const replay = await r.door(body);
          answered(replay);
          const final = replay.body.final as Record<string, unknown>;
          must(replay.body.wrote === false && same(final.allowSubscribe, held.allowSubscribe) && same(final.scope, ["run"]), "replay lost the channel restoration or revived tags");
        }],
        ["a parent edit cannot restore authority to its replaced starter occurrence", async () => {
          const cutAgain = narrowAttestedManagedChild(r.dir, target, findManagedActor(r.dir, r.owner, s.actor)!, { allowSubscribe: ["general"], allowPublish: ["general"] });
          const afterCut = r.rowBytes(s.actor);
          grantActor(r.dir, { ...parent, allowSubscribe: ["general"], allowPublish: ["general"] });
          await refuses(async () => restoreAttestedManagedChannels(r.dir, target, cutAgain, { allowSubscribe: held.allowSubscribe }, false));
          grantActor(r.dir, parent);
          await refuses(async () => restoreAttestedManagedChannels(r.dir, target, cutAgain, { allowSubscribe: held.allowSubscribe }, false));
          must(r.rowBytes(s.actor) === afterCut, "a replaced starter occurrence was adopted");
        }],
      ]);
    } },
    { id: "D18", label: "a live enrollment's attested grant can be narrowed at the same lifecycle", run: async () => {
      const { s, uid } = await fresh({ target: { capabilities: ["run", "tags"] } });
      const body = commitBody(r, s.request, uid);
      answered(await r.door(body));
      const current = findManagedActor(r.dir, r.owner, s.actor);
      if (!current?.originalDelegation || !current.tokenHash || !current.custody || !current.scope.includes("tags"))
        throw new Error("fixture did not enroll an attested agent with tags");
      const { originalDelegation } = current;
      const target = { owner: r.owner, actor: s.actor, lifecycleUid: uid };
      const cutChannels = { allowSubscribe: ["general"], allowPublish: ["general"] };
      const intermediate = withManagedGrantTransaction(r.dir, tx => tx.narrowAttestedManagedChild(target, current, cutChannels));
      const narrowed = narrowAttestedManagedChild(r.dir, target, intermediate, { scope: ["run"] });
      const next = findManagedActor(r.dir, r.owner, s.actor);
      const stored = r.rowBytes(s.actor);
      await inner("D18", 11, [
        ["the channel cut keeps tags", () => must(same(intermediate.allowSubscribe, ["general"]) && intermediate.scope.includes("tags"), "channel cut changed scope or kept the removed channel")],
        ["the tags cut removes tags and keeps the remaining channel", () => must(same(next, narrowed) && same(narrowed.scope, ["run"]) && same(narrowed.allowSubscribe, ["general"]), "fresh read did not see the cut")],
        ["the starter edge, original occurrence, custody and lifecycle survive", () => must(next?.lifecycleUid === uid && same(next.originalDelegation, originalDelegation) && same(next.custody, current.custody) && next.tokenHash === current.tokenHash && captureGrantOccurrence(r.dir, { ...target, uid })?.grantOccurrence === originalDelegation.grantOccurrence, "cut changed the lifecycle or starter edge")],
        ["a wider grant is refused", async () => { await refuses(async () => narrowAttestedManagedChild(r.dir, target, narrowed, { allowSubscribe: ["general", "chan.a"] })); }],
        ["a change to the starter is refused", async () => { await refuses(async () => narrowAttestedManagedChild(r.dir, target, narrowed, { parent: `${r.owner}.other` } as never)); }],
        ["an older expected row is refused", async () => must((await refuses(async () => narrowAttestedManagedChild(r.dir, target, current, {}))) instanceof StoredGrantChanged, "stale expected grant was accepted")],
        ["another lifecycle is refused against the stored row", async () => {
          const lifecycleUid = mintLifecycleUid();
          must((await refuses(async () => narrowAttestedManagedChild(r.dir, { ...target, lifecycleUid }, { ...narrowed, lifecycleUid }, {}))) instanceof StoredGrantChanged, "foreign lifecycle was accepted");
        }],
        ["a no-op keeps the revision and the row bytes", () => must(same(narrowAttestedManagedChild(r.dir, target, narrowed, {}), narrowed) && r.rowBytes(s.actor) === stored, "a refusal or no-op changed storage")],
        ["the persisted restriction advances its revision for each cut", () => must(intermediate.restrictionRevision === 1 && narrowed.restrictionRevision === 2, "unexpected restriction revisions")],
        ["a fresh process reads only the stored grant", () => {
          const ledgerUrl = new URL("../src/ledger.ts", import.meta.url).href;
          const read = `const { findManagedActor } = await import(process.argv[1]);
            const row = findManagedActor(...process.argv.slice(2));
            console.log(JSON.stringify({ scope: row.scope, allowSubscribe: row.allowSubscribe, revision: row.restrictionRevision }));`;
          const output = execFileSync(process.execPath, [...process.execArgv, "--input-type=module", "-e", read, ledgerUrl, r.dir, r.owner, s.actor], { encoding: "utf8", timeout: 15_000 });
          must(same(JSON.parse(output), { scope: ["run"], allowSubscribe: ["general"], revision: 2 }), "a fresh process saw a different grant");
        }],
        ["the existing broker read cut consumes the effective row", async () => {
          const acls = await openAclRegistry(r.wire.nc, r.space, { create: true });
          await commitAcl(acls, `${r.owner}.${s.actor}`, uid, current.allowSubscribe);
          const outcome = await narrowGrantedReads(acls, target, async () => {
            const grant = findManagedActor(r.dir, r.owner, s.actor);
            if (!grant || grant.lifecycleUid === undefined) throw new Error("fixture grant is missing");
            return { ...grant, lifecycleUid: grant.lifecycleUid };
          });
          must(outcome === "narrowed" && same((await readAcl(acls, `${r.owner}.${s.actor}`, uid))?.record.allowSubscribe, ["general"]), "broker ACL retained the removed channel");
        }],
      ]);
      const replay = await r.door(body);
      answered(replay);
      const final = replay.body.final as Record<string, unknown>;
      must(replay.body.wrote === false && same(final.scope, ["run"]) && same(final.subscribe, ["general"]) && same(final.allowSubscribe, ["general"]) && same(final.allowPublish, ["general"]), "replay returned the original wider grant");
    } },
    { id: "D2", label: "through the door: a valid proof with a fresh uid commits with wrote true, the row has the edge to the observed spawner, the pin is written, final equals the request's grant, the uid is claimed and the handoff is consumed once", run: async () => {
      const { parent, s, uid } = await fresh(), log: string[] = [];
      const res = await r.door(commitBody(r, s.request, uid), { parentHandoffKv: recordingKv(r.handoffs, log) });
      const row = findManagedActor(r.dir, r.owner, s.actor);
      await inner("D2", 6, [
        ["the door answers 200 committed with wrote true", () => { answered(res); must(res.body.wrote === true, `wrote=${JSON.stringify(res.body.wrote)}`); }],
        ["the answer names owner, actor, lifecycleUid, instanceId, serveEpoch and parent", () => must(res.body.owner === r.owner && res.body.actor === s.actor && res.body.lifecycleUid === uid &&
          res.body.instanceId === INSTANCE && res.body.serveEpoch === 4 && res.body.parent === `${r.owner}.${parent.actor}`, JSON.stringify(res.body))],
        ["the row has the edge to the observed spawner", () => {
          const edge = row?.originalDelegation;
          must(row?.lifecycleUid === uid && edge !== undefined && edge.parent.lifecycleUid === parent.lifecycleUid && edge.occurrence.kind === "issued-spawn" && edge.occurrence.subject === s.subject,
            "no row, or an edge that does not name the observed spawn and parent");
        }],
        ["the pin is written and is the edge's occurrence", () => must(captureGrantOccurrence(r.dir, { owner: r.owner, actor: s.actor, uid })?.grantOccurrence === row?.originalDelegation?.grantOccurrence, "no pin, or a pin that is not the edge's")],
        ["final equals the request's grant and the row", () => must(same(res.body.final, { subscribe: ["general"], allowSubscribe: row?.allowSubscribe, allowPublish: row?.allowPublish, scope: ["run"], role: "worker", eventPayloads: false }) &&
          same(row?.allowSubscribe, ["general", "chan.a"]) && same(row?.allowPublish, ["general", "chan.a"]), JSON.stringify(res.body.final))],
        ["the uid is claimed and the handoff is consumed once", async () => must(await reservationBytes(r, uid) !== undefined && log.filter(step => step === "consumed").length === 1 &&
          await childHandoffWasConsumed(r.handoffs, r.space, s.subject), `consume puts: ${log.filter(step => step === "consumed").length}`)],
      ]);
    } },
    { id: "D3", label: "through the door: a narrower inside the request, the row, the answer's final and the pin carry the narrowed grant, with eventPayloads false when the host withholds payloads", run: async () => {
      const { s, uid } = await fresh({ target: { eventPayloads: undefined } });
      const res = await r.door(commitBody(r, s.request, uid, { allowPublish: ["general"] }), { eventPayloadsWithheld: true });
      const row = findManagedActor(r.dir, r.owner, s.actor);
      await inner("D3", 4, [
        ["the door answers a committed 200", () => answered(res)],
        ["the row carries the narrowed post list", () => must(row !== undefined && same(row.allowPublish, ["general"]), JSON.stringify(row?.allowPublish))],
        ["the answer's final carries the narrowed post list and equals the row", () => must(same((res.body.final as { allowPublish?: unknown } | undefined)?.allowPublish, ["general"]) &&
          same((res.body.final as { allowSubscribe?: unknown } | undefined)?.allowSubscribe, row?.allowSubscribe), JSON.stringify(res.body.final))],
        ["eventPayloads false is in the row and in final, and the edge's ceiling is the narrowed row", () => must(row?.eventPayloads === false && (res.body.final as { eventPayloads?: unknown } | undefined)?.eventPayloads === false &&
          row.originalDelegation !== undefined && same(row.originalDelegation.ceiling, { scope: row.scope, allowSubscribe: row.allowSubscribe, allowPublish: row.allowPublish, role: row.role }), "the restriction or the ceiling is missing")],
      ]);
    } },
    { id: "D4", label: "through the door: a narrower wider than the request is refused 403 with nothing claimed, consumed or written: an extra subscribe, allowSubscribe or allowPublish, a role change, an unrequested capability", run: async () => {
      const cases: Array<[string, Narrower]> = [
        ["an extra subscribe", { subscribe: ["general", "chan.a"] }], ["an extra allowSubscribe", { allowSubscribe: ["general", "chan.a", "chan.b"] }],
        ["an extra allowPublish", { allowPublish: ["general", "chan.b"] }], ["a role change", { role: "other" }], ["an unrequested capability", { capabilities: ["run", "tags"] }],
      ];
      await inner("D4", cases.length, cases.map(([what, narrower]): [string, () => Promise<void>] => [`${what} is refused 403, with the attempt state as a CommitRefusal body and nothing claimed, consumed or written`, async () => {
        const { s, uid } = await fresh(), res = await r.door(commitBody(r, s.request, uid, narrower));
        refusedByWrite(res, 403);
        must(res.body.code === "permission-denied" && stateOf(res) !== undefined, `no code or no attempt state: ${JSON.stringify(res.body)}`);
        matchesCommitRefusal(res);
        await untouched(r, s, uid);
      }]));
    } },
    { id: "D5", label: "through the door: a uid already taken, by another attempt or by an ordinary row, is refused 409 conflict: the handoff is not consumed and no row is written", run: async () => {
      const reserved = mintLifecycleUid(), heldUid = mintLifecycleUid();
      precondition(await tryReserveUid(r.reg, reserved, { owner: r.owner, actor: r.name(), mintedBy: "another-operation" }) === "won", "the rig could not reserve the uid");
      grantManagedActor(r.dir, { owner: r.owner, actor: r.name(), scope: [], allowSubscribe: [], allowPublish: [], lifecycleUid: heldUid,
        tokenHash: newActorToken().tokenHash, custody: { kind: "remote-manager", instanceId: INSTANCE } });
      const a = await fresh(), b = await fresh();
      const byAttempt = await r.door(commitBody(r, a.s.request, reserved)), byRow = await r.door(commitBody(r, b.s.request, heldUid));
      await inner("D5", 6, [
        ["a uid taken by another attempt is refused 409 with code conflict and a CommitRefusal body", () => { refusedByWrite(byAttempt, 409); must(byAttempt.body.code === "conflict", JSON.stringify(byAttempt.body.code)); matchesCommitRefusal(byAttempt); }],
        ["…its handoff is not consumed", async () => must(!await childHandoffWasConsumed(r.handoffs, r.space, a.s.subject), "the handoff was consumed")],
        ["…no row is written", () => must(findManagedActor(r.dir, r.owner, a.s.actor) === undefined, "a row was written")],
        ["a uid held by an ordinary row is refused 409 with code conflict and a CommitRefusal body", () => { refusedByWrite(byRow, 409); must(byRow.body.code === "conflict", JSON.stringify(byRow.body.code)); matchesCommitRefusal(byRow); }],
        ["…its handoff is not consumed", async () => must(!await childHandoffWasConsumed(r.handoffs, r.space, b.s.subject), "the handoff was consumed")],
        ["…no row is written", () => must(findManagedActor(r.dir, r.owner, b.s.actor) === undefined, "a row was written")],
      ]);
    } },
    { id: "D6", label: "through the door: each of these is refused with no claim, consume or row, and no ordinary child in its place: a proof that does not verify, no served spawn, a name-only parent, a parent regranted after the observed spawn", run: async () => {
      const cases: Array<[string, () => Promise<{ s: Started; request: Started["request"] }>]> = [
        ["a proof that does not verify", async () => { const { s } = await fresh(); return { s, request: { ...s.request, registrationProof: `sha256:${"f".repeat(64)}` } }; }],
        ["no served spawn", async () => { const { s } = await fresh({ served: false }); return { s, request: s.request }; }],
        ["a name-only parent", async () => {
          const upper = r.parent();
          const mid = grantManagedActor(r.dir, { owner: r.owner, actor: r.name(), scope: ["spawn", "run"], allowSubscribe: ["general"], allowPublish: ["general"], parent: `${r.owner}.${upper.actor}`,
            lifecycleUid: mintLifecycleUid(), tokenHash: newActorToken().tokenHash, custody: { kind: "remote-manager", instanceId: INSTANCE } });
          const s = await r.start(mid, { target: { capabilities: ["run"], role: undefined, allowSubscribe: ["general"], allowPublish: ["general"], subscribe: ["general"] } });
          return { s, request: s.request };
        }],
        ["a parent regranted after the observed spawn", async () => {
          const { parent, s } = await fresh();
          grantActor(r.dir, { owner: r.owner, actor: parent.actor, lifecycleUid: parent.lifecycleUid, scope: PARENT_SCOPE, allowSubscribe: PARENT_ACL, allowPublish: PARENT_ACL });
          return { s, request: s.request };
        }],
      ];
      await inner("D6", cases.length, cases.map(([what, make]): [string, () => Promise<void>] => [`${what} is refused with no claim, consume or row, and a CommitRefusal body`, async () => {
        const { s, request } = await make(), uid = mintLifecycleUid(), res = await r.door(commitBody(r, request, uid));
        refusedByWrite(res);
        matchesCommitRefusal(res);
        await untouched(r, s, uid);
      }]));
    } },
    { id: "D6-ungranted", label: "through the door: a commit whose manager actor holds no interactive grant is refused 403 with code permission-denied and the attempt state, every step of the call false, and nothing claimed, consumed or written", run: async () => {
      const { s, uid } = await fresh();
      const verified = await r.door({ owner: r.owner, request: s.request });
      precondition(verified.status === 200 && verified.body.authorized === true, `the manager actor was not granted before the revoke: ${verified.status} ${JSON.stringify(verified.body.error)}`);
      precondition(revokeActor(r.dir, r.owner, s.request.actor), "the manager actor's grant was not removed");
      const res = await r.door(commitBody(r, s.request, uid)).finally(() => {
        grantActor(r.dir, { owner: r.owner, actor: s.request.actor, scope: [...PARENT_SCOPE, "supervise"], allowSubscribe: PARENT_ACL, allowPublish: PARENT_ACL });
      });
      await inner("D6-ungranted", 4, [
        ["the door answers 403 with code permission-denied", () => must(res.status === 403 && res.body.code === "permission-denied", `answered ${res.status} ${JSON.stringify(res.body)}`)],
        ["the body carries the attempt state, every step of this call false", () => nothingTaken(res)],
        ["the body is a CommitRefusal: error, code and state, and nothing else", () => matchesCommitRefusal(res)],
        ["nothing is claimed, consumed or written", async () => { await untouched(r, s, uid); }],
      ]);
    } },
    { id: "D7a", label: "through the door: an exact replay after success reconciles: 200 with wrote false, the same row byte for byte, and no second consume", run: async () => {
      const { s, uid } = await fresh();
      answered(await r.door(commitBody(r, s.request, uid)));
      const before = r.rowBytes(s.actor), log: string[] = [];
      const replay = await r.door(commitBody(r, s.request, uid), { parentHandoffKv: recordingKv(r.handoffs, log) });
      await inner("D7a", 4, [
        ["the replay is answered 200 and committed", () => answered(replay)],
        ["the answer says wrote false", () => must(replay.body.wrote === false, `wrote=${JSON.stringify(replay.body.wrote)}`)],
        ["the answer is the same row at the same uid, byte for byte", () => must(replay.body.lifecycleUid === uid && r.rowBytes(s.actor) === before, "another uid, or the row changed")],
        ["there is no second consume", () => must(!log.includes("consumed"), "a consumed put was made")],
      ]);
    } },
    { id: "D7b", label: "through the door: each field of the attempt receipt changed one at a time holds: the replay is refused, the row is byte for byte and nothing is consumed again. The fields: the lifecycle uid, the token digest, the instance, the manager lifecycle and the final grant", run: async () => {
      const { s, uid } = await fresh();
      answered(await r.door(commitBody(r, s.request, uid)));
      const before = r.rowBytes(s.actor);
      const changed: Array<[string, () => Promise<DoorAnswer>]> = [
        ["the lifecycle uid", () => r.door(commitBody(r, s.request, mintLifecycleUid()))],
        ["the token digest", () => r.door(commitBody(r, r.requestFor(s.actor, newActorToken().tokenHash, s.subject), uid))],
        ["the instance", () => r.door(commitBody(r, r.requestFor(s.actor, s.tokenHash, s.subject, undefined, { instanceId: mintLifecycleUid() }), uid))],
        ["the manager lifecycle", () => r.door(commitBody(r, r.requestFor(s.actor, s.tokenHash, s.subject, undefined, { managerLifecycleUid: mintLifecycleUid() }), uid))],
        ["the final grant", () => r.door(commitBody(r, s.request, uid, { allowPublish: ["general"] }))],
      ];
      await inner("D7b", changed.length, changed.map(([what, ask]): [string, () => Promise<void>] => [`a changed ${what} holds`, async () => {
        const answer = await ask();
        refusedByWrite(answer);
        must(r.rowBytes(s.actor) === before && answer.body.wrote !== true, "the row changed, or the replay was answered as a write");
      }]));
    } },
    { id: "D7c", label: "through the door: a replay whose proof no longer verifies is refused, and the row is untouched: a registration proof that does not match, and a parent regranted since the write", run: async () => {
      const { parent, s, uid } = await fresh();
      answered(await r.door(commitBody(r, s.request, uid)));
      const before = r.rowBytes(s.actor);
      const badProof = await r.door(commitBody(r, { ...s.request, registrationProof: `sha256:${"f".repeat(64)}` }, uid));
      grantActor(r.dir, { owner: r.owner, actor: parent.actor, lifecycleUid: parent.lifecycleUid, scope: PARENT_SCOPE, allowSubscribe: PARENT_ACL, allowPublish: PARENT_ACL });
      const regranted = await r.door(commitBody(r, s.request, uid));
      await inner("D7c", 2, [
        ["a replay with a proof that does not match is refused and the row is untouched", () => { refusedByWrite(badProof); must(r.rowBytes(s.actor) === before, "the row changed"); }],
        ["a replay after the parent was regranted is refused and the row is untouched", () => { refusedByWrite(regranted); must(r.rowBytes(s.actor) === before && regranted.body.wrote !== true, "the row changed, or it was answered as a write"); }],
      ]);
    } },
    { id: "D7d", label: "through the door: a subject that matches with no receipt, a row written by the ordinary path, holds and is never adopted: the row stays byte for byte and gains no edge", run: async () => {
      const { parent, s, uid } = await fresh();
      grantManagedActor(r.dir, { owner: r.owner, actor: s.actor, scope: ["run"], allowSubscribe: ["general"], allowPublish: ["general"], parent: `${r.owner}.${parent.actor}`,
        lifecycleUid: uid, tokenHash: s.tokenHash, custody: { kind: "remote-manager", instanceId: INSTANCE } });
      const before = r.rowBytes(s.actor), res = await r.door(commitBody(r, s.request, uid));
      await inner("D7d", 3, [
        ["the commit is refused, not answered", () => refusedByWrite(res)],
        ["the ordinary row is byte for byte", () => must(r.rowBytes(s.actor) === before, "the row changed")],
        ["it is not adopted: no edge, and the handoff is not consumed", async () => must(findManagedActor(r.dir, r.owner, s.actor)?.originalDelegation === undefined && !await childHandoffWasConsumed(r.handoffs, r.space, s.subject), "the row gained an edge, or the handoff was consumed")],
      ]);
    } },
    { id: "D11b", label: "through the door: after a D2 write the occurrence's pin file is deleted, the state a crash between the two file writes leaves; a same-uid retry removes only this occurrence's row and answers 409 conflict: every step of the call is false, found.rowHeld is true, no step outside found is unknown; the uid stays burned, nothing is consumed again, no row at any uid, every other row and pin byte for byte", run: async () => {
      const parent = r.parent(), s = await r.start(parent), other = await r.start(parent), uid = mintLifecycleUid();
      answered(await r.door(commitBody(r, other.request, mintLifecycleUid())));
      answered(await r.door(commitBody(r, s.request, uid)));
      const otherRow = findManagedActor(r.dir, r.owner, other.actor)!;
      const neighbour = { row: r.rowBytes(other.actor), pin: captureGrantOccurrence(r.dir, { owner: r.owner, actor: other.actor, uid: otherRow.lifecycleUid! }) };
      const claimed = await reservationBytes(r, uid), log: string[] = [];
      rmSync(pinFile(r, s.actor), { force: true });
      precondition(captureGrantOccurrence(r.dir, { owner: r.owner, actor: s.actor, uid }) === undefined, "the pin was not removed");
      const retry = await r.door(commitBody(r, s.request, uid), { parentHandoffKv: recordingKv(r.handoffs, log) });
      const state = stateOf(retry), found = state?.found as Record<string, unknown> | undefined;
      await inner("D11b", 10, [
        ["the retry answers 409 with code conflict", () => must(retry.status === 409 && retry.body.code === "conflict", `answered ${retry.status} ${JSON.stringify(retry.body.code)} ${JSON.stringify(retry.body.error)}`)],
        ["every step of this call is false", () => must(state !== undefined && callSteps.every(step => state[step] === false), JSON.stringify(state))],
        ["found.rowHeld is true", () => must(found?.rowHeld === true, JSON.stringify(found))],
        ["no step outside found is unknown", () => must(state !== undefined && callSteps.every(step => state[step] !== "unknown"), JSON.stringify(state))],
        ["this occurrence's row is removed", () => must(findManagedActor(r.dir, r.owner, s.actor) === undefined, "the row is still there")],
        ["the uid stays burned and unchanged", async () => must(claimed !== undefined && await reservationBytes(r, uid) === claimed, "the claim changed or is gone")],
        ["nothing is consumed a second time", () => must(!log.includes("consumed"), "a consumed put was made")],
        ["no row at any uid for the actor", () => must(findManagedActor(r.dir, r.owner, s.actor) === undefined && retry.body.wrote !== true, "a row exists, or wrote true")],
        ["every other row and pin is byte for byte", () => must(r.rowBytes(other.actor) === neighbour.row && same(captureGrantOccurrence(r.dir, { owner: r.owner, actor: other.actor, uid: otherRow.lifecycleUid! }), neighbour.pin), "another row or pin changed")],
        ["the body is a CommitRefusal: error, code and state, and nothing else", () => matchesCommitRefusal(retry)],
      ]);
    } },
    { id: "D11b-regranted", label: "through the door: after a D2 write the occurrence's pin file is deleted and the parent is regranted, then a same-uid retry still removes only this occurrence's row and answers the terminal 409 conflict of D11b: every step of the call false, found.rowHeld true, no step outside found unknown; the row is absent afterwards, the uid stays burned, nothing is consumed again, and the body is a CommitRefusal", run: async () => {
      const { parent, s, uid } = await fresh();
      answered(await r.door(commitBody(r, s.request, uid)));
      const claimed = await reservationBytes(r, uid), log: string[] = [];
      rmSync(pinFile(r, s.actor), { force: true });
      precondition(captureGrantOccurrence(r.dir, { owner: r.owner, actor: s.actor, uid }) === undefined, "the pin was not removed");
      grantActor(r.dir, { owner: r.owner, actor: parent.actor, lifecycleUid: parent.lifecycleUid, scope: PARENT_SCOPE, allowSubscribe: PARENT_ACL, allowPublish: PARENT_ACL });
      const retry = await r.door(commitBody(r, s.request, uid), { parentHandoffKv: recordingKv(r.handoffs, log) });
      const state = stateOf(retry), found = state?.found as Record<string, unknown> | undefined;
      await inner("D11b-regranted", 8, [
        ["the retry answers 409 with code conflict, not a refusal for the regranted parent", () => must(retry.status === 409 && retry.body.code === "conflict", `answered ${retry.status} ${JSON.stringify(retry.body.code)} ${JSON.stringify(retry.body.error)}`)],
        ["every step of this call is false", () => must(state !== undefined && callSteps.every(step => state[step] === false), JSON.stringify(state))],
        ["found.rowHeld is true", () => must(found?.rowHeld === true, JSON.stringify(found))],
        ["no step outside found is unknown", () => must(state !== undefined && callSteps.every(step => state[step] !== "unknown"), JSON.stringify(state))],
        ["this occurrence's row is absent afterwards", () => must(findManagedActor(r.dir, r.owner, s.actor) === undefined, "the row is still there, so the actor is stranded")],
        ["the uid stays burned and unchanged", async () => must(claimed !== undefined && await reservationBytes(r, uid) === claimed, "the claim changed or is gone")],
        ["nothing is consumed a second time", () => must(!log.includes("consumed") && retry.body.wrote !== true, "a consumed put was made, or wrote true")],
        ["the body is a CommitRefusal: error, code and state, and nothing else", () => matchesCommitRefusal(retry)],
      ]);
    } },
    { id: "D11a-nokv", label: "through the door: a commit on a plane that holds no child handoff store is refused 503 with code unavailable and the attempt state, every step of the call false, and nothing claimed, consumed or written", run: async () => {
      const { s, uid } = await fresh();
      const res = await r.door(commitBody(r, s.request, uid), {}, { noHandoffKv: true });
      await inner("D11a-nokv", 4, [
        ["the door answers 503 with code unavailable", () => must(res.status === 503 && res.body.code === "unavailable", `answered ${res.status} ${JSON.stringify(res.body)}`)],
        ["the body carries the attempt state, every step of this call false", () => nothingTaken(res)],
        ["the body is a CommitRefusal: error, code and state, and nothing else", () => matchesCommitRefusal(res)],
        ["nothing is claimed, consumed or written", async () => { await untouched(r, s, uid); }],
      ]);
    } },
    { id: "D9-types", label: "through the door: a narrower whose values have the wrong type is a 400 before anything is read or written: a capability list that is a string, a role that is a number, a subscribe, allowSubscribe or allowPublish that is not a list of strings, and an event restriction that is not false", run: async () => {
      const cases: Array<[string, unknown]> = [
        ["capabilities as a string", { capabilities: "run" }], ["role as a number", { role: 5 }], ["subscribe as a string", { subscribe: "general" }],
        ["allowSubscribe holding a number", { allowSubscribe: [1] }], ["allowPublish as an object", { allowPublish: { general: true } }], ["eventPayloads true", { eventPayloads: true }],
      ];
      await inner("D9-types", cases.length, cases.map(([what, narrower]): [string, () => Promise<void>] => [`${what} is a 400 with nothing claimed, consumed or written`, async () => {
        const { s, uid } = await fresh(), res = await r.door(commitBody(r, s.request, uid, narrower));
        must(res.status === 400, `answered ${res.status} ${JSON.stringify(res.body)}`);
        await untouched(r, s, uid);
      }]));
    } },
    { id: "D4-schema", label: "host.openapi.json says what the door answers for a refused commit: CommitRefusal allows no property beyond error, code and state, and the verify operation's 400, 403, 409 and 412 answers are one of Error or CommitRefusal", run: async () => {
      const oneOf = { oneOf: [refOf("Error"), refOf("CommitRefusal")] };
      await inner("D4-schema", 5, [
        ["CommitRefusal allows no property beyond error, code and state", () => must(at("components", "schemas", "CommitRefusal", "additionalProperties") === false, JSON.stringify(at("components", "schemas", "CommitRefusal", "additionalProperties")))],
        ...["400", "403", "409", "412"].map((status): [string, () => void] => [`the ${status} answer is oneOf Error or CommitRefusal`, () =>
          must(same(at("paths", VERIFY, "post", "responses", status, "content", "application/json", "schema"), oneOf), JSON.stringify(at("paths", VERIFY, "post", "responses", status, "content", "application/json", "schema")))]),
      ]);
    } },
    { id: "D11c", label: "through the door: a second retry after D11b answers 409 conflict, every step of the call is false, found.rowHeld is false, and nothing changes", run: async () => {
      const { s, uid } = await fresh();
      answered(await r.door(commitBody(r, s.request, uid)));
      rmSync(pinFile(r, s.actor), { force: true });
      await r.door(commitBody(r, s.request, uid));
      const claimed = await reservationBytes(r, uid), log: string[] = [], rows = r.rowBytes(s.actor);
      const second = await r.door(commitBody(r, s.request, uid), { parentHandoffKv: recordingKv(r.handoffs, log) });
      const state = stateOf(second), found = state?.found as Record<string, unknown> | undefined;
      await inner("D11c", 6, [
        ["the second retry answers 409 with code conflict", () => must(second.status === 409 && second.body.code === "conflict", `answered ${second.status} ${JSON.stringify(second.body.code)} ${JSON.stringify(second.body.error)}`)],
        ["every step of this call is false", () => must(state !== undefined && callSteps.every(step => state[step] === false), JSON.stringify(state))],
        ["found.rowHeld is false", () => must(found?.rowHeld === false, JSON.stringify(found))],
        ["the uid stays burned and nothing is consumed", async () => must(await reservationBytes(r, uid) === claimed && !log.includes("consumed"), "the claim changed or a consumed put was made")],
        ["no row at any uid", () => must(findManagedActor(r.dir, r.owner, s.actor) === undefined && r.rowBytes(s.actor) === rows, "a row appeared")],
        ["the answer is never wrote true", () => must(second.body.wrote !== true, "wrote true")],
      ]);
    } },
    { id: "D11a-status", label: "through the door: a commit refusal with code unavailable, a claim that does not complete, answers 503 and carries the attempt state, which does not call the claim unclaimed", run: async () => {
      const { s, uid } = await fresh();
      const claim = async (): Promise<"won" | "burned"> => { throw new Error("rig: the claim did not complete"); };
      const res = await r.door(commitBody(r, s.request, uid), { claimUid: claim });
      const state = stateOf(res);
      await inner("D11a-status", 4, [
        ["the door answers 503", () => must(res.status === 503, `answered ${res.status} ${JSON.stringify(res.body.error)}`)],
        ["the body carries code unavailable", () => must(res.body.code === "unavailable", JSON.stringify(res.body.code))],
        ["the body carries the attempt state", () => must(state !== undefined && "found" in state, JSON.stringify(res.body))],
        ["the state says whether the uid is claimed is unknown, and nothing is consumed or written", () => must(state?.uidClaimed === "unknown" && state.handoffConsumed === false && state.rowWritten === false, JSON.stringify(state))],
      ]);
    } },
    { id: "D16", label: "through the door: two commits racing for one uid: one wins, the other is refused, and the handoff is consumed once", run: async () => {
      const p = r.parent(), a = await r.start(p), b = await r.start(p), uid = mintLifecycleUid(), log: string[] = [];
      const [x, y] = await Promise.all([r.door(commitBody(r, a.request, uid), { parentHandoffKv: recordingKv(r.handoffs, log) }), r.door(commitBody(r, b.request, uid), { parentHandoffKv: recordingKv(r.handoffs, log) })]);
      const won = [x, y].filter(res => res.status === 200 && res.body.committed === true);
      await inner("D16", 4, [
        ["exactly one commit wins", () => must(won.length === 1, `${won.length} won: ${x.status}, ${y.status}`)],
        ["the other is refused", () => must([x, y].filter(res => res.status >= 400 && res.status !== 400).length === 1, `${x.status}, ${y.status}`)],
        ["exactly one row is written", () => must([a, b].filter(s => findManagedActor(r.dir, r.owner, s.actor) !== undefined).length === 1, "not exactly one row")],
        ["the handoff is consumed once", () => must(log.filter(step => step === "consumed").length === 1, `consume puts: ${log.filter(step => step === "consumed").length}`)],
      ]);
    } },
    { id: "D17", label: "through the door: attested is true with an issued-spawn proof, and false for a name-only parent, a parent regranted after the spawn, a run's spawn and no spawn; computing it writes nothing and the handoff is neither prepared nor admitted nor consumed", run: async () => {
      const log: string[] = [], over = { parentHandoffKv: recordingKv(r.handoffs, log) };
      const ask = (s: Started, request: Started["request"] = s.request) => r.door({ owner: r.owner, request }, over);
      const proven = await fresh(), noSpawn = await fresh({ served: false });
      const upper = r.parent();
      const mid = grantManagedActor(r.dir, { owner: r.owner, actor: r.name(), scope: ["spawn", "run"], allowSubscribe: ["general"], allowPublish: ["general"], parent: `${r.owner}.${upper.actor}`,
        lifecycleUid: mintLifecycleUid(), tokenHash: newActorToken().tokenHash, custody: { kind: "remote-manager", instanceId: INSTANCE } });
      const nameOnly = await r.start(mid, { target: { capabilities: ["run"], role: undefined, allowSubscribe: ["general"], allowPublish: ["general"], subscribe: ["general"] } });
      const regranted = await fresh();
      grantActor(r.dir, { owner: r.owner, actor: regranted.parent.actor, lifecycleUid: regranted.parent.lifecycleUid, scope: PARENT_SCOPE, allowSubscribe: PARENT_ACL, allowPublish: PARENT_ACL });
      const run = await fresh();
      const answers = { proven: await ask(proven.s), noSpawn: await ask(noSpawn.s), nameOnly: await ask(nameOnly), regranted: await ask(regranted.s),
        run: await ask(run.s, { ...run.s.request, spawn: { served: run.s.subject, runId: "run1" } } as Started["request"]) };
      const noKv = await fresh(), noKvAnswer = await r.door({ owner: r.owner, request: noKv.s.request }, over, { noHandoffKv: true });
      const tight = await fresh({ association: false });
      const tightCaller = { owner: r.owner, actor: tight.parent.actor, uid: tight.parent.lifecycleUid! };
      recordParentAdmission(r.dir, r.space, "spawn", tight.s.subject, { ...captureGrantOccurrence(r.dir, tightCaller)!, ceiling: { scope: ["run"], allowSubscribe: ["general"], allowPublish: ["general"] } });
      const tightAnswer = await ask(tight.s);
      await inner("D17", 8, [
        ["attested is true with an issued-spawn proof", () => must(answers.proven.status === 200 && answers.proven.body.attested === true, `${answers.proven.status} attested=${JSON.stringify(answers.proven.body.attested)}`)],
        ["attested is false for a name-only parent", () => must(answers.nameOnly.status === 200 && answers.nameOnly.body.attested === false, `${answers.nameOnly.status} attested=${JSON.stringify(answers.nameOnly.body.attested)}`)],
        ["attested is false for a parent regranted after the spawn", () => must(answers.regranted.status === 200 && answers.regranted.body.attested === false, `${answers.regranted.status} attested=${JSON.stringify(answers.regranted.body.attested)}`)],
        ["a run's spawn is never attested true: false, or refused by the verify", () => must((answers.run.status === 200 && answers.run.body.attested === false) || (answers.run.status >= 400 && answers.run.body.attested !== true), `${answers.run.status} attested=${JSON.stringify(answers.run.body.attested)}`)],
        ["attested is false with no spawn", () => must(answers.noSpawn.status === 200 && answers.noSpawn.body.attested === false, `${answers.noSpawn.status} attested=${JSON.stringify(answers.noSpawn.body.attested)}`)],
        ["attested is false when the plane holds no child handoff store, so the commit could not succeed", () => must(noKvAnswer.status === 200 && noKvAnswer.body.attested === false, `${noKvAnswer.status} attested=${JSON.stringify(noKvAnswer.body.attested)}`)],
        ["attested is false when the recorded admission ceiling is narrower than the request, so the commit would refuse", () => must(tightAnswer.status === 200 && tightAnswer.body.attested === false, `${tightAnswer.status} attested=${JSON.stringify(tightAnswer.body.attested)}`)],
        ["computing it writes nothing: no row, no claim, and the handoff is neither prepared nor admitted nor consumed", async () => {
          for (const s of [proven.s, noSpawn.s, nameOnly, regranted.s, run.s, noKv.s, tight.s]) must(findManagedActor(r.dir, r.owner, s.actor) === undefined && !await childHandoffWasConsumed(r.handoffs, r.space, s.subject), `${s.actor} has a row or a consumed handoff`);
          must(log.length === 0, `handoff puts: ${log.join(", ")}`);
        }],
      ]);
    } },
  ];
}
