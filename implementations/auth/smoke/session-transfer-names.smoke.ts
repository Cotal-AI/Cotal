// The host's record of a session transfer's name (SPEC 13.22), at the ledger and at the connect: the name's rights, its
// end and its cleanup follow the record that the enrollment wrote. An agent that only happens to be called like one,
// from before such names were reserved, stays an ordinary agent.
//
// Run: pnpm smoke:session-transfer-names:auth
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mintLifecycleUid, SESSION_TRANSFER_MAX_MS, SESSION_TRANSFER_SIDES, sessionTransferActor, type SessionTransferSide } from "@cotal-ai/core";
import { emitSentinel } from "@cotal-ai/smoke-kit";
import { deriveOwnerToken, ledgerRowFilename, managedActorLedgerDir, newActorToken, NO_AGENT_LINKS } from "../src/index.js";
import { endedSessionTransfers, findManagedActor, grantActor, grantManagedActor, ledgerAclResolver, ledgerAuthorizeAgentExchange } from "../src/ledger.js";
import { calloutPermissions } from "../src/permissions.js";
import { managedRetirementAuthority, type ManagedRetirementDeps } from "../src/service-managed-retirement.js";
import { sessionTransferReceiver } from "../src/session-transfer-names.js";

let passed = 0, failed = 0;
const check = (name: string, ok: boolean, detail?: unknown): void => {
  if (ok) { passed++; console.log(`PASS ${name}`); } else { failed++; console.log(`FAIL ${name} - ${JSON.stringify(detail)}`); }
};
const text = (run: () => unknown): string => { try { run(); return "given"; } catch (e) { return (e as Error).message; } };

const dir = mkdtempSync(join(tmpdir(), "cotal-transfer-names-"));
try {
  const owner = deriveOwnerToken("a".repeat(64), "person"), space = "transfer-names";
  const instanceId = mintLifecycleUid(), custody = { kind: "remote-manager" as const, instanceId };
  grantActor(dir, { owner, actor: "person", scope: ["spawn", "artifacts", "artifacts-read"], allowSubscribe: ["general"], allowPublish: ["general"] });
  const parent = `${owner}.person`;
  const give = (actor: string, more: object) => {
    const { actorToken, tokenHash } = newActorToken(), lifecycleUid = mintLifecycleUid();
    grantManagedActor(dir, { owner, actor, scope: [], allowSubscribe: [], allowPublish: [], parent, tokenHash, lifecycleUid, custody, ...more } as Parameters<typeof grantManagedActor>[1]);
    return { actor, actorToken, lifecycleUid };
  };
  const recorded = (transfer: string, side: SessionTransferSide) =>
    give(sessionTransferActor(transfer, side), { scope: [SESSION_TRANSFER_SIDES[side].capability], sessionTransfer: { transfer, side } });
  /** Change the stored row of `actor`, as time or an earlier version would have left it. */
  const rewrite = (actor: string, change: (row: Record<string, unknown>) => Record<string, unknown>): void => {
    const fileOf = (name: string) => join(managedActorLedgerDir(dir), ledgerRowFilename(owner, name)), path = fileOf(actor), row = change(JSON.parse(readFileSync(path, "utf8")));
    if (row.actor !== actor) rmSync(path);
    writeFileSync(fileOf(String(row.actor)), JSON.stringify(row), { mode: 0o600 });
  };
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
  const rights = calloutPermissions(ledgerAclResolver(dir, NO_AGENT_LINKS));
  const signIn = async (who: { actor: string; lifecycleUid: string }, scope: string[]) => rights(
    { owner, space, scope: [], act: { actor: who.actor, lifecycleUid: who.lifecycleUid, scope } } as never, "connid0000000000000", "readerid00000000000") as { pub: { allow: string[] }; sub: { allow: string[] } };

  const id = "0123456789abcdef0123456789abcdef";
  check("a name of that form is refused to an agent's grant without the record, to a person's grant, and to a record of another transfer or side",
    [
      text(() => give(sessionTransferActor(id, "in"), { scope: ["artifacts-read"] })),
      text(() => grantActor(dir, { owner, actor: sessionTransferActor(id, "in"), scope: ["artifacts-read"], allowSubscribe: [], allowPublish: [] })),
      text(() => give(sessionTransferActor(id, "in"), { scope: ["artifacts-read"], sessionTransfer: { transfer: "f".repeat(32), side: "in" } })),
      text(() => give(sessionTransferActor(id, "in"), { scope: ["artifacts-read"], sessionTransfer: { transfer: id, side: "out" } })),
      text(() => give("plain", { scope: ["artifacts-read"], sessionTransfer: { transfer: id, side: "in" } })),
    ].every((said) => /session transfer/.test(said)));
  check("a recorded name is refused with any other right",
    [{ scope: ["artifacts-read", "spawn"] }, { scope: ["artifacts-read"], allowSubscribe: ["general"] }, { scope: ["artifacts-read"], allowPublish: ["general"] }, { scope: ["artifacts-read"], role: "helper" }, { scope: ["artifacts"] }]
      .every((more) => /session transfer/.test(text(() => give(sessionTransferActor(id, "in"), { ...more, sessionTransfer: { transfer: id, side: "in" } })))));

  const target = recorded(id, "in"), held = findManagedActor(dir, owner, target.actor);
  const rows = await signIn(target, ["artifacts-read"]);
  check("a recorded name signs in with the file requests of its side and nothing else",
    held?.sessionTransfer?.side === "in" && rows.pub.allow.some((row) => row.includes(".artifacts.fetch-begin.")) &&
    !rows.pub.allow.some((row) => row.includes(".chat.") || row.includes(".artifacts.share.") || row.includes(".manager.")), rows);
  const stands = sessionTransferReceiver(dir, owner, sessionTransferActor(id, "out"), parent);
  check("the source's name is given out with the receiver that the host recorded", stands?.lifecycleUid === target.lifecycleUid && stands.instanceId === instanceId && stands.transfer === id, stands);

  // An agent of an earlier version that has such a name: its row carries no record.
  const old = give("earlier", { scope: ["artifacts-read"], allowSubscribe: ["general"], allowPublish: ["general"] });
  const namesake = { ...old, actor: sessionTransferActor("e".repeat(32), "in") };
  rewrite("earlier", (row) => ({ ...row, actor: namesake.actor, grantedAt: ago(3 * SESSION_TRANSFER_MAX_MS) }));
  const agent = await signIn(namesake, ["artifacts-read"]);
  check("an ordinary agent with such a name keeps an agent's rights and gets none of a transfer's",
    agent.pub.allow.some((row) => row.includes(".chat.")) && JSON.stringify(agent) !== JSON.stringify(rows), agent.pub.allow.slice(0, 5));
  check("an ordinary agent with such a name still signs in after the longest a transfer lasts, and no cleanup lists it",
    ledgerAuthorizeAgentExchange(dir, owner, namesake.actor, namesake.actorToken).lifecycleUid === old.lifecycleUid && endedSessionTransfers(dir).length === 0, endedSessionTransfers(dir));
  check("an ordinary agent with such a name is no receiver", /no computer of this person waits/.test(text(() => sessionTransferReceiver(dir, owner, sessionTransferActor("e".repeat(32), "out"), parent))));

  check("a recorded name signs in while its time lasts", ledgerAuthorizeAgentExchange(dir, owner, target.actor, target.actorToken).lifecycleUid === target.lifecycleUid);
  rewrite(target.actor, (row) => ({ ...row, grantedAt: ago(SESSION_TRANSFER_MAX_MS) }));
  check("a recorded name whose time is over gets no new sign-in, is no receiver, and is the only one the cleanup lists",
    /has ended/.test(text(() => ledgerAuthorizeAgentExchange(dir, owner, target.actor, target.actorToken))) &&
    /no computer of this person waits/.test(text(() => sessionTransferReceiver(dir, owner, sessionTransferActor(id, "out"), parent))) &&
    JSON.stringify(endedSessionTransfers(dir)) === JSON.stringify([{ owner, actor: target.actor, lifecycleUid: target.lifecycleUid }]), endedSessionTransfers(dir));

  // A pass whose authority store does not answer: no registry of this process is one that `openLifecycleRegistry` opened.
  const released: string[] = [];
  const cleanup = managedRetirementAuthority({
    dir, space, dataAccount: { signingSeed: "" }, barrierReg: { space }, retirement: {} as ManagedRetirementDeps["retirement"], retirementFlights: new Map(),
    observeLegacyManagerGate: async () => null, refuseIfFenced: () => {},
    deprovisionManagedFootprint: async (_owner, actor) => { released.push(actor); }, serializedForAlias: (_dir, _owner, _actor, run) => run(),
  });
  const pass = await cleanup.retireEndedSessionTransfers().then(() => "retired", (e: Error) => e.message);
  check("a cleanup that can't retire the lifecycle says so and leaves the row, so that the next pass finds the name",
    pass.includes(target.actor) && released.length === 0 && endedSessionTransfers(dir).length === 1 && findManagedActor(dir, owner, target.actor)?.lifecycleUid === target.lifecycleUid, { pass, released });
} catch (e) {
  failed++; console.log(`FAIL fixture: ${(e as Error).stack}`);
} finally { rmSync(dir, { recursive: true, force: true }); }
console.log(`session transfer names: ${passed} passed, ${failed} failed`);
emitSentinel({ passed, failed });
process.exit(failed ? 1 : 0);
