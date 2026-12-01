/**
 * Delegation-attenuation smoke (broker-free): the ENVELOPE rule over the actor ledger.
 *
 * Everything under an owner stays within the spawner's own grant — a spawn-scoped actor delegates
 * only a SUBSET of what it holds (channel ACLs by pattern containment, capability scope by set
 * inclusion). Pins BOTH enforcement boundaries:
 *  - authorship (`grantManagedActor`): an over-envelope row is never written, and the refusal
 *    names the exact widening re-grant (the operator's repair command);
 *  - agent bearer exchange (`ledgerAuthorizeAgentExchange`): the envelope is a STANDING invariant —
 *    narrowing the spawner refuses its agents' next refresh, revoking the spawner revokes them.
 * Plus the exemptions that make it a delegation rule, not a straitjacket: an admin spawner and a
 * parentless (operator/roster) row are the authority and attenuate nothing.
 * Run: pnpm smoke:auth-attenuation
 */
import assert from "node:assert/strict";
import { createAccount } from "@nats-io/nkeys";
import { mkdtempSync, rmSync, existsSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  authorizeDelegatedUserIntentAdmission,
  findManagedActor,
  grantActor,
  grantManagedActor,
  revokeActor,
  newActorToken,
  ledgerAuthorizeAgentExchange,
  ledgerRowFilename,
  managedActorLedgerDir,
  type AuthorizeDelegatedUserIntentAdmissionArgs,
} from "../src/index.js";
import { EpEnvelopeError, PLUGIN_CHANNEL_ROOT, eventChannel, mintLifecycleUid, remoteManagerServePrincipal } from "@cotal-ai/core";

let failures = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  if (!ok) {
    failures++;
    console.error(`✗ ${label}`, detail ?? "");
  } else {
    console.log(`✓ ${label}`);
  }
}
function rejects(label: string, fn: () => unknown, needle?: string): string {
  try {
    fn();
    check(`${label} (expected rejection)`, false);
    return "";
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    check(needle && !msg.includes(needle) ? `${label} (rejected but wrong reason: ${msg})` : label, !needle || msg.includes(needle));
    return msg;
  }
}

const dir = mkdtempSync(join(tmpdir(), "cotal-attenuation-"));
const OWNER = `u_${"a".repeat(26)}`; // derived-owner grammar: u_ + 26 × [a-z2-7]
const OTHER = `u_${"b".repeat(26)}`;
const CLI = `${OWNER}.cli`;

const pluginChannel = `${PLUGIN_CHANNEL_ROOT}.linear.inbox`;
const routedSpawner = "plugin_spawner";
function grantRoutedSpawner(channels: string[]) {
  grantActor(dir, { owner: OWNER, actor: routedSpawner, scope: ["spawn"], allowSubscribe: channels, allowPublish: channels });
}

function checkLocalRoutedGrant() {
  grantRoutedSpawner([">"]);
  const parent = `${OWNER}.${routedSpawner}`;
  const row: Parameters<typeof grantManagedActor>[1] = {
    owner: OWNER, actor: "local_plugin_child", parent, scope: [], custody: { kind: "foreground" },
    allowSubscribe: [pluginChannel], allowPublish: [pluginChannel],
    tokenHash: newActorToken().tokenHash, lifecycleUid: mintLifecycleUid(),
  };
  const refused = rejects("routed local grant refuses a plugin channel under a chat-only parent",
    () => grantManagedActor(dir, row, true), "would exceed its spawner's grant");
  check("routed local grant names both ACL overreaches and leaves no managed row",
    refused.includes(`read [${pluginChannel}] beyond [>]`) && refused.includes(`post [${pluginChannel}] beyond [>]`) &&
    findManagedActor(dir, OWNER, row.actor) === undefined, refused);
  const legacy = grantManagedActor(dir, { ...row, actor: "local_legacy_child", lifecycleUid: mintLifecycleUid() }, false);
  check("off-state local grant still accepts the same channel under the chat wildcard", legacy.allowPublish[0] === pluginChannel);
  grantRoutedSpawner([pluginChannel]);
  grantManagedActor(dir, row, true);
  const saved = findManagedActor(dir, OWNER, row.actor);
  check("routed local grant writes an exact plugin grant under an explicit parent",
    saved?.parent === parent && saved.allowSubscribe.length === 1 && saved.allowSubscribe[0] === pluginChannel &&
    saved.allowPublish.length === 1 && saved.allowPublish[0] === pluginChannel);
}

async function checkRoutedIntentAdmission() {
  grantRoutedSpawner([">"]);
  const account = createAccount();
  const accountPublicKey = account.getPublicKey();
  account.clear();
  const space = "routed-admission", instanceId = mintLifecycleUid(), managerLifecycleUid = mintLifecycleUid();
  const actor = "intent_plugin_child";
  let enabled = false, aliasReads = 0;
  const args: AuthorizeDelegatedUserIntentAdmissionArgs = {
    dir, owner: OWNER, platformOwner: OTHER, space, accountPublicKey, now: Date.now(),
    request: {
      v: 1, kind: "delegated-user-intent", space, accountPublicKey, instanceId,
      actor: routedSpawner, requestId: mintLifecycleUid(),
      intent: { operation: "launch", target: { actor, subscribe: [pluginChannel], allowPublish: [pluginChannel] } },
    },
    observeAssignment: async () => ({ v: 1, space, accountPublicKey, instanceId, lifecycleUid: managerLifecycleUid, assignmentRevision: 3, state: "assigned" }),
    observeManagerGate: async () => ({ state: "open", principal: remoteManagerServePrincipal(OTHER, instanceId), processEpoch: 4, registrationRevision: 5 }),
    resolvePluginChannelState: async (requested) => { assert.equal(requested, space); return { enabled }; },
    observeLaunchRecord: async () => { throw new Error("launch admission must not look up a retirement target"); },
    observeAliasRecords: async () => { aliasReads++; return []; },
  };
  const legacy = await authorizeDelegatedUserIntentAdmission(args);
  check("off-state delegated admission still accepts the same channel under the chat wildcard", legacy.state === "admitted");
  enabled = true;
  await assert.rejects(authorizeDelegatedUserIntentAdmission(args), (error: unknown) =>
    error instanceof EpEnvelopeError && error.code === "permission-denied" &&
    error.message.includes(`read [${pluginChannel}] beyond [>]`) && error.message.includes(`post [${pluginChannel}] beyond [>]`));
  check("routed delegated admission refuses a chat-only parent before observing alias records",
    aliasReads === 1 && findManagedActor(dir, OWNER, actor) === undefined);
  grantRoutedSpawner([pluginChannel]);
  const admitted = await authorizeDelegatedUserIntentAdmission(args);
  check("routed delegated admission accepts the explicit plugin grant without writing a managed row",
    admitted.state === "admitted" && admitted.parent === `${OWNER}.${routedSpawner}` && aliasReads === 2 &&
    findManagedActor(dir, OWNER, actor) === undefined);
}

try {
  checkLocalRoutedGrant();
  await checkRoutedIntentAdmission();

  // ---- the spawner: a spawn-scoped human within [general, review.>] ----
  grantActor(dir, {
    owner: OWNER, actor: "cli", scope: ["spawn"],
    allowSubscribe: ["general", "review.>"], allowPublish: ["general"], label: "smoke human",
  });

  // ---- authorship boundary ----
  const within = grantManagedActor(dir, { custody: { kind: "foreground" },
    owner: OWNER, actor: "rev", scope: [], parent: CLI,
    allowSubscribe: ["general", "review.pua"], allowPublish: ["general"], tokenHash: newActorToken().tokenHash, lifecycleUid: mintLifecycleUid(),
  });
  check("a within-envelope delegation is written (concrete channel under the subtree entry)", within.actor === "rev");
  const recur = grantManagedActor(dir, { custody: { kind: "foreground" },
    owner: OWNER, actor: "spawner2", scope: ["spawn"], parent: CLI,
    allowSubscribe: ["review.>"], allowPublish: ["general"], tokenHash: newActorToken().tokenHash, lifecycleUid: mintLifecycleUid(),
  });
  check("scope [spawn] delegates within a [spawn] spawner (recursive spawn stays possible)", recur.scope.includes("spawn"));

  const overRead = rejects(
    "an over-envelope READ is refused (ops.secret beyond [general, review.>])",
    () => grantManagedActor(dir, { custody: { kind: "foreground" },
      owner: OWNER, actor: "spy", scope: [], parent: CLI,
      allowSubscribe: ["ops.secret"], allowPublish: [], tokenHash: newActorToken().tokenHash, lifecycleUid: mintLifecycleUid(),
    }),
    "delegation only narrows",
  );
  check("…the refusal names the exact widening re-grant (full-row upsert: scope+lists+label kept)",
    overRead.includes(`cotal actor grant cli --owner ${OWNER} --scope 'spawn' --allow-subscribe 'general,review.>,ops.secret' --allow-publish 'general' --label 'smoke human'`),
    overRead);
  check("…and no row was written", !existsSync(join(managedActorLedgerDir(dir), `${OWNER}.spy.json`)));
  rejects(
    "a wildcard READ wider than the subtree is refused (review.> ⊅ >)",
    () => grantManagedActor(dir, { custody: { kind: "foreground" },
      owner: OWNER, actor: "spy", scope: [], parent: CLI,
      allowSubscribe: [">"], allowPublish: [], tokenHash: newActorToken().tokenHash, lifecycleUid: mintLifecycleUid(),
    }),
    "read [>] beyond",
  );
  rejects(
    "an over-envelope POST is refused independently of read",
    () => grantManagedActor(dir, { custody: { kind: "foreground" },
      owner: OWNER, actor: "spy", scope: [], parent: CLI,
      allowSubscribe: ["general"], allowPublish: ["review.pua"], tokenHash: newActorToken().tokenHash, lifecycleUid: mintLifecycleUid(),
    }),
    "post [review.pua] beyond [general]",
  );
  rejects(
    "an over-envelope SCOPE is refused (admin beyond [spawn]) — the admin-persona pickup is closed",
    () => grantManagedActor(dir, { custody: { kind: "foreground" },
      owner: OWNER, actor: "boss", scope: ["admin"], parent: CLI,
      allowSubscribe: ["general"], allowPublish: ["general"], tokenHash: newActorToken().tokenHash, lifecycleUid: mintLifecycleUid(),
    }),
    "scope [admin] beyond [spawn]",
  );
  // `run` carries the whole spawn set, so a run holder hands on `spawn`; the converse stays refused.
  grantActor(dir, { owner: OWNER, actor: "runner", scope: ["run"], allowSubscribe: ["general"], allowPublish: ["general"] });
  let fromRun: { scope: string[] } | undefined, fromRunError: unknown;
  try {
    fromRun = grantManagedActor(dir, { custody: { kind: "foreground" },
      owner: OWNER, actor: "runkid", scope: ["spawn"], parent: `${OWNER}.runner`,
      allowSubscribe: ["general"], allowPublish: ["general"], tokenHash: newActorToken().tokenHash, lifecycleUid: mintLifecycleUid(),
    });
  } catch (e) {
    fromRunError = e;
  }
  check("scope [spawn] delegates within a [run] spawner (run carries the spawn set)", fromRun?.scope.includes("spawn") === true, fromRunError);
  rejects(
    "scope [run] is refused under a [spawn] spawner",
    () => grantManagedActor(dir, { custody: { kind: "foreground" },
      owner: OWNER, actor: "runspy", scope: ["run"], parent: CLI,
      allowSubscribe: ["general"], allowPublish: ["general"], tokenHash: newActorToken().tokenHash, lifecycleUid: mintLifecycleUid(),
    }),
    "scope [run] beyond [spawn]",
  );
  // The ledger's vocabulary stays open: a parent-held token outside the static agent set delegates.
  grantActor(dir, { owner: OWNER, actor: "opsparent", scope: ["spawn", "supervise", "machine-vitals"], allowSubscribe: ["general"], allowPublish: ["general"] });
  let opsKid: { scope: string[] } | undefined, opsError: unknown;
  try {
    opsKid = grantManagedActor(dir, { custody: { kind: "foreground" },
      owner: OWNER, actor: "opskid", scope: ["supervise", "machine-vitals"], parent: `${OWNER}.opsparent`,
      allowSubscribe: ["general"], allowPublish: [], tokenHash: newActorToken().tokenHash, lifecycleUid: mintLifecycleUid(),
    });
  } catch (e) {
    opsError = e;
  }
  check("a parent-held token outside the static agent set delegates (supervise, machine-vitals)",
    opsKid?.scope.includes("supervise") === true && opsKid.scope.includes("machine-vitals"), opsError);
  rejects(
    "a cross-owner delegation is refused (agents live under their spawner's owner)",
    () => grantManagedActor(dir, { custody: { kind: "foreground" },
      owner: OTHER, actor: "mole", scope: [], parent: CLI,
      allowSubscribe: ["general"], allowPublish: [], tokenHash: newActorToken().tokenHash, lifecycleUid: mintLifecycleUid(),
    }),
    "cross-owner",
  );
  const ghostMsg = rejects(
    "an unknown spawner principal is refused (no grant = no delegation authority)",
    () => grantManagedActor(dir, { custody: { kind: "foreground" },
      owner: OWNER, actor: "ghostkid", scope: [], parent: `${OWNER}.ghost`,
      allowSubscribe: ["general"], allowPublish: [], tokenHash: newActorToken().tokenHash, lifecycleUid: mintLifecycleUid(),
    }),
    "has no grant in this space",
  );
  // A spawner's own ACL is the CEILING for everything spawned under it, so the repair for a missing
  // spawner decides that ceiling - and this is the arm with NO ROW to copy that ceiling from. Every
  // line it could print is wrong in one of two ways: one carrying real-looking channel values invents
  // them, and one short of all three flags widens the spawner on paste, because `runActor` fills an
  // omitted flag with `>`. Both were shipped here in turn and both were caught by pasting them. So
  // the property is not "print a better command", it is PRINT NO COMMAND: the refusal names the verb,
  // the flags and the default in prose, and leaves nothing an operator can select and run.
  const ghostPasteable = /cotal actor grant\s+\S/.exec(ghostMsg)?.[0] ?? "";
  check(
    "the missing-spawner refusal names both ACL flags and the wide default they fall back to",
    /--allow-subscribe/.test(ghostMsg) && /--allow-publish/.test(ghostMsg) && /WIDE default/.test(ghostMsg),
    ghostMsg,
  );
  // `\s+\S` and not `` [^`\s] ``: the first version required exactly one ASCII space, so
  // `cotal actor grant  ghost --owner ...` with two spaces, or a tab, or a newline, satisfied the cell
  // and still pasted wide. A security lens found that by running those shapes against it. The
  // property is "followed by an operand", and any run of whitespace then a non-space is one.
  check(
    "and it prints NO pasteable grant line: no `cotal actor grant` in it is followed by an operand",
    /cotal actor grant/.test(ghostMsg) && ghostPasteable === "",
    ghostPasteable || ghostMsg,
  );
  rejects(
    "a malformed ACL entry is refused at the row WRITE (non-terminal '>' never enters an envelope)",
    () => grantActor(dir, { owner: OWNER, actor: "typo", scope: [], allowSubscribe: ["review.>.x"], allowPublish: [] }),
    "only valid as the last segment",
  );
  rejects(
    "a shell-hostile scope entry is refused at the row WRITE (capability tokens only)",
    () => grantActor(dir, { owner: OWNER, actor: "typo", scope: ["x; touch /tmp/pwn"], allowSubscribe: ["general"], allowPublish: [] }),
    "plain capability token",
  );

  // ---- the exemptions ----
  const boot = grantManagedActor(dir, { custody: { kind: "foreground" },
    owner: OWNER, actor: "rosterboot", scope: [], // no parent: operator/roster boot
    allowSubscribe: ["anything.at.all"], allowPublish: ["anything.at.all"], tokenHash: newActorToken().tokenHash, lifecycleUid: mintLifecycleUid(),
  });
  check("a parentless row attenuates nothing (the operator is the authority)", boot.allowSubscribe[0] === "anything.at.all");
  grantActor(dir, {
    owner: OTHER, actor: "op", scope: ["admin"], allowSubscribe: ["general"], allowPublish: ["general"],
  });
  const byAdmin = grantManagedActor(dir, { custody: { kind: "foreground" },
    owner: OTHER, actor: "wide", scope: ["spawn"], parent: `${OTHER}.op`,
    allowSubscribe: [">"], allowPublish: [">"], tokenHash: newActorToken().tokenHash, lifecycleUid: mintLifecycleUid(),
  });
  check("an admin spawner attenuates nothing (operator authority, even beyond its own lists)", byAdmin.allowSubscribe[0] === ">");

  // ---- exchange boundary: the envelope is a STANDING invariant ----
  const { actorToken, tokenHash } = newActorToken();
  grantManagedActor(dir, { custody: { kind: "foreground" },
    owner: OWNER, actor: "worker", scope: [], parent: CLI,
    allowSubscribe: ["general", "review.pua"], allowPublish: ["general"], tokenHash, lifecycleUid: mintLifecycleUid(),
  });
  const minted = ledgerAuthorizeAgentExchange(dir, OWNER, "worker", actorToken);
  check("a within-envelope agent exchanges (parent rides the grant)", minted.parent === CLI);
  const normalRefusal = rejects("a wrong secret has the ordinary pre-secret refusal", () =>
    ledgerAuthorizeAgentExchange(dir, OWNER, "worker", "wrong-secret"), "unknown agent or wrong secret");
  const workerRow = join(managedActorLedgerDir(dir), ledgerRowFilename(OWNER, "worker"));
  const heldWorkerRow = `${workerRow}.saved`;
  let routingRead = false;
  try {
    await ledgerAuthorizeAgentExchange(dir, OWNER, "worker", actorToken, async () => {
      renameSync(workerRow, heldWorkerRow);
      routingRead = true;
      writeFileSync(workerRow, "{", { mode: 0o600 });
      return { enabled: false };
    });
    check("a row damaged during the routing read must not mint a bearer", false);
  } catch (e) {
    check("the post-routing row recheck uses the same refusal as a bad secret", routingRead && e instanceof Error && e.message === normalRefusal);
  } finally {
    if (routingRead) renameSync(heldWorkerRow, workerRow);
  }
  // The operator NARROWS the spawner (upsert) — the already-granted agent's next refresh must refuse.
  grantActor(dir, {
    owner: OWNER, actor: "cli", scope: ["spawn"], allowSubscribe: ["general"], allowPublish: ["general"], label: "smoke human",
  });
  const narrowed = rejects(
    "narrowing the spawner refuses the agent's NEXT exchange (≤ bearer TTL, not never)",
    () => ledgerAuthorizeAgentExchange(dir, OWNER, "worker", actorToken),
    "CURRENT grant",
  );
  check("…naming the widening re-grant back", narrowed.includes("--allow-subscribe 'general,review.pua'"), narrowed);
  // The operator REVOKES the spawner — its agents die with it at their next refresh.
  revokeActor(dir, OWNER, "cli");
  rejects(
    "revoking the spawner revokes its agents at their next exchange",
    () => ledgerAuthorizeAgentExchange(dir, OWNER, "worker", actorToken),
    "no longer granted",
  );
  // Re-grant wide again — the same agent heals with NO respawn (the row itself was never touched).
  grantActor(dir, {
    owner: OWNER, actor: "cli", scope: ["spawn"], allowSubscribe: ["general", "review.>"], allowPublish: ["general"],
  });
  check("re-widening the spawner heals the agent's exchange (row untouched, no respawn needed)",
    ledgerAuthorizeAgentExchange(dir, OWNER, "worker", actorToken).parent === CLI);

  // ---- transitivity: the WHOLE chain must hold, not just the immediate link ----
  const gk = newActorToken();
  grantManagedActor(dir, { custody: { kind: "foreground" },
    owner: OWNER, actor: "grandkid", scope: [], parent: `${OWNER}.spawner2`,
    allowSubscribe: ["review.pua"], allowPublish: [], tokenHash: gk.tokenHash, lifecycleUid: mintLifecycleUid(),
  });
  check("a grandchild within every link exchanges (cli → spawner2 → grandkid)",
    ledgerAuthorizeAgentExchange(dir, OWNER, "grandkid", gk.actorToken).parent === `${OWNER}.spawner2`);
  revokeActor(dir, OWNER, "cli");
  const revokedMsg = rejects(
    "revoking the ROOT refuses the grandchild's exchange (transitive, not single-hop)",
    () => ledgerAuthorizeAgentExchange(dir, OWNER, "grandkid", gk.actorToken),
    "no longer granted",
  );
  check(
    "the missing ancestor is named without asking the operator to recreate its grant",
    revokedMsg.includes("(an ancestor)") && revokedMsg.includes("Renewal requires that spawner's grant.") && !revokedMsg.includes("re-grant"),
    revokedMsg,
  );
  rejects(
    "…and the surviving child cannot mint NEW grandchildren under the revoked root",
    () => grantManagedActor(dir, { custody: { kind: "foreground" },
      owner: OWNER, actor: "gk2", scope: [], parent: `${OWNER}.spawner2`,
      allowSubscribe: ["review.pua"], allowPublish: [], tokenHash: newActorToken().tokenHash, lifecycleUid: mintLifecycleUid(),
    }),
    "has no grant in this space",
  );
  grantActor(dir, { owner: OWNER, actor: "cli", scope: ["spawn"], allowSubscribe: ["general"], allowPublish: ["general"] });
  rejects(
    "an ANCESTOR narrowed below a deep descendant refuses that descendant's exchange",
    () => ledgerAuthorizeAgentExchange(dir, OWNER, "grandkid", gk.actorToken),
    "CURRENT grant",
  );
  grantActor(dir, { owner: OWNER, actor: "cli", scope: ["spawn"], allowSubscribe: ["general", "review.>"], allowPublish: ["general"] });
  check("re-widening the root heals the whole chain",
    ledgerAuthorizeAgentExchange(dir, OWNER, "grandkid", gk.actorToken).parent === `${OWNER}.spawner2`);
  // Legitimate upserts can close a parent LOOP (a parentless root re-parented under its own
  // descendant) — the walk must fail closed on the cycle, not spin or allow.
  const la = newActorToken();
  grantManagedActor(dir, { custody: { kind: "foreground" },
    owner: OWNER, actor: "loopa", scope: ["spawn"], allowSubscribe: ["general"], allowPublish: [], tokenHash: la.tokenHash, lifecycleUid: mintLifecycleUid(),
  });
  grantManagedActor(dir, { custody: { kind: "foreground" },
    owner: OWNER, actor: "loopb", scope: ["spawn"], parent: `${OWNER}.loopa`,
    allowSubscribe: ["general"], allowPublish: [], tokenHash: newActorToken().tokenHash, lifecycleUid: mintLifecycleUid(),
  });
  rejects(
    "re-parenting a root under its own descendant is refused (cycle, fail closed)",
    () => grantManagedActor(dir, { custody: { kind: "foreground" },
      owner: OWNER, actor: "loopa", scope: ["spawn"], parent: `${OWNER}.loopb`,
      allowSubscribe: ["general"], allowPublish: [], tokenHash: la.tokenHash, lifecycleUid: mintLifecycleUid(),
    }),
    "cycle",
  );

  // ---- role delegation: a role is RECEIVE reach (shared task queue), delegated via `role:<r>` ----
  rejects(
    "a child role outside the spawner's scope is refused (role = shared task-queue reach)",
    () => grantManagedActor(dir, { custody: { kind: "foreground" },
      owner: OWNER, actor: "taskbot", scope: [], role: "reviewer", parent: CLI,
      allowSubscribe: ["general"], allowPublish: [], tokenHash: newActorToken().tokenHash, lifecycleUid: mintLifecycleUid(),
    }),
    "delegated with the `role:reviewer` capability",
  );
  grantActor(dir, {
    owner: OWNER, actor: "cli", scope: ["spawn", "role:reviewer"], allowSubscribe: ["general", "review.>"], allowPublish: ["general"],
  });
  const tb = newActorToken();
  check("the same role within a `role:reviewer` capability is written",
    grantManagedActor(dir, { custody: { kind: "foreground" },
      owner: OWNER, actor: "taskbot", scope: [], role: "reviewer", parent: CLI,
      allowSubscribe: ["general"], allowPublish: [], tokenHash: tb.tokenHash, lifecycleUid: mintLifecycleUid(),
    }).role === "reviewer");
  // ---- the lifecycle uid is CALLER-supplied in the managed space (issue #702) ----
  rejects("a managed grant without a lifecycle uid is refused (the ledger never mints one)",
    () => grantManagedActor(dir, { custody: { kind: "foreground" },
      owner: OWNER, actor: "uidless", scope: [], parent: CLI,
      allowSubscribe: ["general"], allowPublish: [], tokenHash: newActorToken().tokenHash,
    } as Omit<Parameters<typeof grantManagedActor>[1], "lifecycleUid">),
    "lifecycle uid");
  const ctlUid = mintLifecycleUid();
  check("the control row carrying the caller's uid is written with exactly that uid",
    grantManagedActor(dir, { custody: { kind: "foreground" },
      owner: OWNER, actor: "uidctl", scope: [], parent: CLI,
      allowSubscribe: ["general"], allowPublish: [], tokenHash: newActorToken().tokenHash, lifecycleUid: ctlUid,
    }).lifecycleUid === ctlUid);
  grantActor(dir, {
    owner: OWNER, actor: "cli", scope: ["spawn"], allowSubscribe: ["general", "review.>"], allowPublish: ["general"],
  });
  rejects(
    "dropping the role capability refuses the role-holder's NEXT exchange (standing invariant)",
    () => ledgerAuthorizeAgentExchange(dir, OWNER, "taskbot", tb.actorToken),
    `role "reviewer" beyond`,
  );
  rejects(
    "a shell-hostile role is refused at the row write (plain token only)",
    () => grantActor(dir, { owner: OWNER, actor: "roletypo", scope: [], allowSubscribe: ["general"], allowPublish: [], role: "a b'c" }),
    "plain token",
  );

  // ---- a spawner's own event channel lets it hand each child that child's own, and no other ----
  const ev = (actor: string) => eventChannel({ owner: OWNER, actor });
  grantManagedActor(dir, { custody: { kind: "foreground" },
    owner: OWNER, actor: "conv", scope: ["spawn"], parent: CLI,
    allowSubscribe: ["general"], allowPublish: ["general"], tokenHash: newActorToken().tokenHash, lifecycleUid: mintLifecycleUid(),
  });
  rejects("a spawner that may not post its own events cannot hand a child its event channel",
    () => grantManagedActor(dir, { custody: { kind: "foreground" },
      owner: OWNER, actor: "evkid0", scope: [], parent: `${OWNER}.conv`,
      allowSubscribe: [], allowPublish: [ev("evkid0")], tokenHash: newActorToken().tokenHash, lifecycleUid: mintLifecycleUid(),
    }),
    "delegation only narrows");
  grantActor(dir, { owner: OWNER, actor: "cli", scope: ["spawn"], allowSubscribe: ["general", "review.>"], allowPublish: ["general", `events.${OWNER}.>`] });
  grantManagedActor(dir, { custody: { kind: "foreground" },
    owner: OWNER, actor: "conv", scope: ["spawn"], parent: CLI,
    allowSubscribe: ["general"], allowPublish: [ev("conv"), "general"], tokenHash: newActorToken().tokenHash, lifecycleUid: mintLifecycleUid(),
  });
  const evKid = newActorToken();
  check("a spawner holding only its own event channel hands a child the child's own",
    grantManagedActor(dir, { custody: { kind: "foreground" },
      owner: OWNER, actor: "evkid", scope: [], parent: `${OWNER}.conv`,
      allowSubscribe: [], allowPublish: [ev("evkid")], tokenHash: evKid.tokenHash, lifecycleUid: mintLifecycleUid(),
    }).allowPublish[0] === ev("evkid"));
  check("…and the child exchanges under that standing rule", ledgerAuthorizeAgentExchange(dir, OWNER, "evkid", evKid.actorToken).actor === "evkid");
  rejects("…but never a sibling's event channel",
    () => grantManagedActor(dir, { custody: { kind: "foreground" },
      owner: OWNER, actor: "evkid2", scope: [], parent: `${OWNER}.conv`,
      allowSubscribe: [], allowPublish: [ev("evkid")], tokenHash: newActorToken().tokenHash, lifecycleUid: mintLifecycleUid(),
    }),
    "delegation only narrows");
  rejects("…nor the owner's whole event subtree",
    () => grantManagedActor(dir, { custody: { kind: "foreground" },
      owner: OWNER, actor: "evkid3", scope: [], parent: `${OWNER}.conv`,
      allowSubscribe: [], allowPublish: [`events.${OWNER}.>`], tokenHash: newActorToken().tokenHash, lifecycleUid: mintLifecycleUid(),
    }),
    "delegation only narrows");
  rejects("…nor the same actor's event channel under another owner",
    () => grantManagedActor(dir, { custody: { kind: "foreground" },
      owner: OWNER, actor: "evkid4", scope: [], parent: `${OWNER}.conv`,
      allowSubscribe: [], allowPublish: [eventChannel({ owner: OTHER, actor: "evkid4" })], tokenHash: newActorToken().tokenHash, lifecycleUid: mintLifecycleUid(),
    }),
    "delegation only narrows");
  rejects("…and a child of another owner still cannot be delegated, even with only its own event channel",
    () => grantManagedActor(dir, { custody: { kind: "foreground" },
      owner: OTHER, actor: "evkid5", scope: [], parent: `${OWNER}.conv`,
      allowSubscribe: [], allowPublish: [eventChannel({ owner: OTHER, actor: "evkid5" })], tokenHash: newActorToken().tokenHash, lifecycleUid: mintLifecycleUid(),
    }),
    "different owner");
  grantActor(dir, { owner: OWNER, actor: "cli", scope: ["spawn"], allowSubscribe: ["general", "review.>"], allowPublish: ["general"] });
  rejects("narrowing the root's events refuses the chain's next exchange at the spawner's own link",
    () => ledgerAuthorizeAgentExchange(dir, OWNER, "evkid", evKid.actorToken),
    `post [${ev("conv")}] beyond`);

  // ---- the repair command is copy-paste SAFE (free-form fields shell-escaped) ----
  grantActor(dir, {
    owner: OTHER, actor: "op2", scope: ["spawn"], allowSubscribe: ["general"], allowPublish: ["general"], label: "it's dave",
  });
  const escMsg = rejects(
    "an over-envelope delegation under a quoted-label spawner still refuses",
    () => grantManagedActor(dir, { custody: { kind: "foreground" },
      owner: OTHER, actor: "kid", scope: [], parent: `${OTHER}.op2`,
      allowSubscribe: ["ops"], allowPublish: [], tokenHash: newActorToken().tokenHash, lifecycleUid: mintLifecycleUid(),
    }),
    "delegation only narrows",
  );
  check("…and the repair command shell-escapes the free-form label", escMsg.includes(`--label 'it'\\''s dave'`), escMsg);
  // Unchanged posture: a wrong secret still gets the UNIFORM deny (pre-authentication surface).
  rejects(
    "a wrong secret still gets the uniform pre-auth deny (no envelope detail leaked)",
    () => ledgerAuthorizeAgentExchange(dir, OWNER, "worker", "not-the-token"),
    "unknown agent or wrong secret",
  );
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\nATTENUATION SMOKE ${failures === 0 ? "OK ✅" : `FAILED ❌ (${failures})`}`);
process.exit(failures ? 1 : 0);
