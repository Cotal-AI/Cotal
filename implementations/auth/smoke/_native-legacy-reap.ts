/**
 * An older CLI's `app-identity reap` over the conversation records this version keeps.
 *
 * A released Claude or Codex plugin runs `cotal app-identity reap --space <space>` from its own CLI
 * when it connects, over the same `app-identities` folder this version writes. This cell writes one
 * record of each kept shape with the current CLI (proof, proofless with and without an account, a
 * proofless record whose raw secret this version discarded, and a pending request), lets each
 * consumer exit, runs the released reap,
 * and then requires that a record and its grant end together: a record the released CLI cannot read
 * keeps its grant and its files, a record it retires is gone only after the authority reports the
 * exact lifecycle terminal, and the current CLI can still retire everything that stays.
 *
 * Run from personal-native-recovery.smoke.ts:
 * `NATIVE_LEGACY_REAP_CLI=<released cotal> tsx implementations/auth/smoke/personal-native-recovery.smoke.ts --resume-approval --legacy-reap`
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { saveIdpSession } from "../src/login.js";
import type { ApprovalAuthority } from "./_approval-authority.js";

interface LegacyReapContext {
  home: string;
  space: string;
  idpUrl: string;
  human: string;
  authority: ApprovalAuthority;
  env: NodeJS.ProcessEnv;
  cliProvision(args: string[]): Promise<void>;
  cliVia(args: string[]): Promise<void>;
  recordDir(session: string): string;
  granted(actor: string): Promise<boolean>;
  footprint(actor: string): string | undefined;
  check(name: string, condition: unknown, detail?: unknown): void;
}

type Saved = { requestId: string; token: string; proof?: unknown; accountKey?: string; tokenHashOnly?: true; remote: { material?: { actor: string; lifecycleUid: string } } };

const shapes = [
  { session: "legacy-reap-released", name: "legacy_reap_released", login: "subject", resume: false, released: true },
  { session: "legacy-reap-proof", name: "legacy_reap_proof", login: "subject", resume: true },
  { session: "legacy-reap-account", name: "legacy_reap_account", login: "subject", resume: false },
  { session: "legacy-reap-no-subject", name: "legacy_reap_no_subject", login: "none", resume: false },
  { session: "legacy-reap-pending", name: "legacy_reap_pending", login: "subject", resume: true, pending: true },
] as const;

function runReleased(cli: string, args: string[], env: NodeJS.ProcessEnv, cwd: string): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cli, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (part) => { out += part; });
    child.stderr.on("data", (part) => { out += part; });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, out }));
  });
}

export async function observeLegacyReap(o: LegacyReapContext): Promise<void> {
  const cli = process.env.NATIVE_LEGACY_REAP_CLI;
  if (!cli) throw new Error("--legacy-reap needs NATIVE_LEGACY_REAP_CLI set to a released cotal executable");
  const { authority } = o;
  authority.retirement.driverRan = true;
  const record = (session: string): Saved | undefined => {
    const file = join(o.recordDir(session), "identity.json");
    return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as Saved : undefined;
  };
  const login = { token: o.human, sub: "recovery-fixture-human", expiresAt: Math.floor(Date.now() / 1000) + 900 };

  for (const shape of shapes) {
    if (shape.login === "none") saveIdpSession(o.home, o.idpUrl, { token: login.token, expiresAt: login.expiresAt });
    authority.availability.resume = shape.resume;
    try {
      const args = ["provision", "--space", o.space, "--name", shape.name, "--session", shape.session, "--events"];
      if ("pending" in shape) await o.cliVia(args);
      else await o.cliProvision(args);
    } finally {
      authority.availability.resume = true;
      saveIdpSession(o.home, o.idpUrl, login);
    }
    // The current CLI's own reap keeps a dead proofless consumer's approval and discards its raw
    // secret. It runs before the other shapes exist, so it changes only this one.
    if ("released" in shape) {
      const kept = record(shape.session)!;
      await o.cliVia(["reap", "--space", o.space]);
      o.check("the current reap keeps a stopped proofless approval and discards its raw secret", record(shape.session)?.requestId === kept.requestId &&
        record(shape.session)?.tokenHashOnly === true && !existsSync(join(o.recordDir(shape.session), "actor.token")) &&
        await o.granted(kept.remote.material!.actor), record(shape.session));
    }
  }

  const before = new Map<string, Saved | undefined>(shapes.map((shape) => [shape.session, record(shape.session)]));
  const proof = before.get("legacy-reap-proof"), account = before.get("legacy-reap-account");
  const noSubject = before.get("legacy-reap-no-subject"), pending = before.get("legacy-reap-pending");
  o.check("the current CLI wrote a proof record, a proofless record with an account, one without, and a pending request",
    !!proof?.proof && !!proof.accountKey && !!proof.remote.material &&
    !account?.proof && !!account?.accountKey && !!account.remote.material &&
    !noSubject?.proof && !noSubject?.accountKey && !!noSubject?.remote.material &&
    !!pending && !pending.remote.material,
    [...before].map(([session, r]) => ({ session, proof: !!r?.proof, accountKey: !!r?.accountKey, issued: !!r?.remote.material })));
  for (const [session, r] of before) {
    const actor = r?.remote.material?.actor;
    if (actor) o.check(`${session}: its grant is live before the released reap`, await o.granted(actor) && o.footprint(actor) === "live");
  }

  const deletes = authority.counts.deletes, issues = authority.counts.issues;
  const reaped = await runReleased(cli, ["app-identity", "reap", "--space", o.space], o.env, join(o.home, "workspace"));
  console.log(JSON.stringify({ release: process.env.NATIVE_LEGACY_REAP_RELEASE ?? cli, code: reaped.code, out: reaped.out.trim().slice(0, 400) }));
  o.check("the released reap completed", reaped.code === 0, reaped.out);
  o.check("the released reap issued nothing", authority.counts.issues === issues);

  const outcomes: Array<{ session: string; kept: boolean; grant: boolean; phase?: string }> = [];
  for (const [session, r] of before) {
    const actor = r?.remote.material?.actor;
    if (!actor) continue;
    const after = record(session), grant = await o.granted(actor);
    outcomes.push({ session, kept: !!after, grant, phase: o.footprint(actor) });
    if (after) {
      o.check(`${session}: a record the released reap kept still holds its grant and unchanged files`,
        grant && o.footprint(actor) === "live" && JSON.stringify(after) === JSON.stringify(r) &&
        (!!after.tokenHashOnly || existsSync(join(o.recordDir(session), "actor.token"))) && existsSync(join(o.recordDir(session), "sentinel.creds")), { after, grant });
    } else {
      o.check(`${session}: a record the released reap removed has its exact lifecycle retired at the authority`,
        !grant && o.footprint(actor) === "terminal" && !existsSync(o.recordDir(session)), { grant, phase: o.footprint(actor) });
    }
  }
  console.log(JSON.stringify({ release: process.env.NATIVE_LEGACY_REAP_RELEASE ?? cli, outcomes }));
  o.check("the released reap sent one retirement per record it removed and none for a record it kept",
    authority.counts.deletes - deletes === outcomes.filter((x) => !x.kept).length, { deletes: authority.counts.deletes - deletes, outcomes });
  o.check("a proof-bearing approval survives the released reap with its grant", outcomes.find((x) => x.session === "legacy-reap-proof")?.kept === true);
  const pendingAfter = record("legacy-reap-pending");
  console.log(JSON.stringify({ release: process.env.NATIVE_LEGACY_REAP_RELEASE ?? cli, pendingKept: !!pendingAfter }));
  o.check("the released reap issued nothing for the abandoned pending request and left it removed or unchanged",
    authority.requests.get(pending!.requestId)?.state === "pending" && (!pendingAfter || JSON.stringify(pendingAfter) === JSON.stringify(pending)));
  if (pendingAfter) {
    await o.cliVia(["retire", "--dir", o.recordDir("legacy-reap-pending")]);
    o.check("the current CLI removes the pending request the released reap kept, without an issued identity",
      !record("legacy-reap-pending") && authority.requests.get(pending!.requestId)?.state === "pending");
  }

  for (const { session, kept } of outcomes) {
    if (!kept) continue;
    const actor = before.get(session)!.remote.material!.actor;
    await o.cliVia(["retire", "--dir", o.recordDir(session)]);
    o.check(`${session}: the current CLI still retires what the released reap kept`,
      !record(session) && !await o.granted(actor) && o.footprint(actor) === "terminal", { phase: o.footprint(actor) });
  }
}
