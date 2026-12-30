import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { EpEnvelopeError, isIssuedCaller, principalKey, type EpEffectOutcome, type EpErrorCode, type EpServeContext } from "@cotal-ai/core";
import { onlyTakesAway, type SelectionChange, type SelectionRefusal } from "@cotal-ai/core/agent-selection";
import { changeSeatSkillsGuarded, isCommandFailure, ownedSeatSkillsDir, readLibrary, readRemoteSelection, SkillPackageError, skillsConsent, type RefusedPackage } from "@cotal-ai/workspace";
import type { ManagerConfig } from "./manager-config.js";
import { MAX_SKILL_REQUEST_BYTES, SKILLS_REFUSED_KIND } from "./manager-skills-contract.js";
import { skillSelectionReply } from "./manager-skill-report.js";
import { packageRefusal, SkillUploads, type SkillUploadPart } from "./manager-skill-upload.js";
import type { ManagedAgent } from "./seat-types.js";

const denied = "Only this computer's owner with the skills scope can make this request.";
const unchecked = "This computer could not check with the sign-in service whether you may make this request. Try again.";
const signedOut = "This computer is no longer signed in to Cotal, so it could not check whether you may make this request. Sign in again there, in the Cotal app or with `cotal login`.";
const expired = "This agent lifecycle is no longer held by this computer.";
const unavailable = "This Manager does not serve skills for an owned computer.";
const refuse = (code: EpErrorCode, message: string, details?: Record<string, unknown>[], outcome: EpEffectOutcome = "not-executed"): never => {
  throw new EpEnvelopeError(code, message, details?.map((detail) => ({ kind: SKILLS_REFUSED_KIND, ...detail })), outcome);
};

function requireChanges(): void {
  if (!skillsConsent()) refuse("failed-precondition", "This computer blocks adding and changing skills.", [{ reason: "switched-off" }]);
}

function selectionRefusal(problem: Exclude<SelectionRefusal, { reason: "nothing-to-change" }>): never {
  if (problem.reason === "stale") return refuse("failed-precondition", "The skill list revision has moved.", [{ reason: "revision", revision: problem.revision }]);
  if (problem.reason === "unknown-package") return refuse("failed-precondition", "A package of the change is not stored here.", [{ reason: "package" }]);
  return refuse("bad-request", "This change is not a valid skill selection.", [{ reason: problem.reason }]);
}

export class ManagerSkills {
  private readonly uploads = new SkillUploads();
  private readonly cursorKey = randomBytes(32);
  private refusedSaid = "";

  constructor(private readonly config: Readonly<ManagerConfig>, private readonly localExecution: () => boolean,
    private readonly findTarget: (target: NonNullable<EpServeContext["request"]["target"]>) => ManagedAgent | undefined,
    private readonly isRetired: (id: string, lifecycleUid: string) => boolean) {}

  async packages(ctx: EpServeContext) {
    const caller = await this.authorize(ctx);
    const { cursor } = ctx.request.args as { cursor?: string };
    const after = cursor === undefined ? undefined : this.readCursor(caller, cursor);
    const library = this.onHost(readLibrary);
    this.nameRefused(library.refused);
    const packages = library.packages.map(({ package: { name, version, checksum } }) => ({ name, version, checksum }));
    const key = ({ name, version }: { name: string; version: string }) => `${name}@${version}`;
    packages.sort((a, b) => key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0);
    const page = packages.filter((pkg) => after === undefined || key(pkg) > after).slice(0, 51);
    const rows = page.slice(0, 50);
    this.beforeReply(ctx);
    return { changes: skillsConsent() ? "on" : "off", packages: rows, ...(page.length > rows.length ? { nextCursor: this.cursor(caller, key(rows.at(-1)!)) } : {}) };
  }

  async add(ctx: EpServeContext) {
    const caller = await this.authorize(ctx);
    requireChanges();
    if ((ctx.requestBytes ?? Infinity) > MAX_SKILL_REQUEST_BYTES) packageRefusal("A package request may be at most 192 KiB.");
    let writing = false;
    try {
      const result = await this.uploads.add(caller, ctx.request.args as unknown as SkillUploadPart, {
        beforeWrite: async () => { await this.authorize(ctx); return requireChanges; },
        writing: () => { writing = true; },
      });
      this.beforeReply(ctx, writing ? "executed" : "not-executed");
      return result;
    } catch (error) { return this.hostError(error, writing); }
  }

  async list(ctx: EpServeContext) {
    await this.authorize(ctx);
    const { dir, app } = this.target(ctx);
    const reply = this.onHost(() => skillSelectionReply(dir, app, readRemoteSelection(dir)));
    this.beforeReply(ctx, "not-executed", dir);
    return reply;
  }

  async change(ctx: EpServeContext) {
    await this.authorize(ctx);
    const { dir, app } = this.target(ctx);
    const { from, change } = ctx.request.args as { from: number; change: SelectionChange };
    const checkSetting = () => { if (!onlyTakesAway(change)) requireChanges(); };
    checkSetting();
    if (!validSelectionPins(change)) refuse("bad-request", "This change is not a valid skill selection.");
    let writing = false;
    try {
      const check = () => this.checkTarget(ctx, dir);
      const checkAccess = async () => {
        await this.authorize(ctx);
        return () => { check(); checkSetting(); };
      };
      const result = await changeSeatSkillsGuarded(dir, from, change, {
        beforeRead: checkAccess,
        beforeWrite: checkAccess,
        writing: () => { writing = true; },
      });
      if (!result.ok && result.refusal.reason !== "nothing-to-change") {
        if (result.refusal.reason === "stale") { await this.authorize(ctx); check(); }
        selectionRefusal(result.refusal);
      }
      const read = readRemoteSelection(dir);
      if (result.ok && read.stored.selection.revision < result.stored.selection.revision) throw new Error("The written skill revision could not be read back.");
      const reply = skillSelectionReply(dir, app, read);
      this.beforeReply(ctx, writing ? "executed" : "not-executed", dir);
      return reply;
    } catch (error) { return this.hostError(error, writing); }
  }

  private async authorize(ctx: EpServeContext): Promise<string> {
    const { subject, requestSubject, identity } = ctx;
    const remote = this.config.remoteAuthority;
    if (this.config.pooled || !remote?.authorizeSkills || !this.localExecution()) return refuse("unimplemented", unavailable);
    const { caller } = subject;
    if (subject.route !== "inst" || subject.instanceId !== identity.instanceId || subject.instanceId !== remote.instanceId ||
        identity.epoch !== remote.serveGrant.epoch || caller.owner !== remote.owner || !isIssuedCaller(caller) || !requestSubject)
      return refuse("permission-denied", denied);
    let allowed;
    try { allowed = await remote.authorizeSkills(requestSubject); }
    catch (error) {
      console.error("The computer could not confirm skills authority:", error);
      // Only the host's own refusal says something about the caller. An outage or a late answer says nothing.
      const code = (error as { code?: unknown } | null)?.code;
      if (!(error instanceof EpEnvelopeError && code === "permission-denied"))
        return refuse("unavailable", code === "signed-out" || code === "session-rejected" ? signedOut : unchecked);
    }
    if (!allowed) return refuse("permission-denied", denied);
    return `${caller.owner}.${caller.actor}.${caller.uid}`;
  }

  private target(ctx: EpServeContext): { dir: string; app: string } {
    const target = ctx.request.target;
    if (!target || target.owner !== ctx.subject.caller.owner || ctx.subject.target?.mode !== "owner") return refuse("permission-denied", denied);
    if (this.isRetired(principalKey(target.owner, target.actor).key, target.lifecycleUid)) return refuse("expired", expired);
    const agent = this.findTarget(target);
    if (!agent) return refuse("expired", expired);
    if (agent.handedOff || agent.delegated) return refuse("unimplemented", unavailable);
    const dir = this.onHost(() => ownedSeatSkillsDir(this.config.workspaceRoot, target.lifecycleUid, this.config.space, agent.name));
    if (!dir) return refuse("internal", "This agent's skill list could not be read.");
    return { dir, app: agent.agent };
  }

  private checkTarget(ctx: EpServeContext, dir: string): void {
    if (this.target(ctx).dir !== dir) refuse("expired", expired);
  }

  private beforeReply(ctx: EpServeContext, outcome: EpEffectOutcome = "not-executed", dir?: string): void {
    if (ctx.request.replyExpected && !ctx.beforeReply) refuse("internal", "The computer could not confirm the reply.", undefined, outcome);
    ctx.beforeReply?.(async () => {
      try { await this.authorize(ctx); }
      catch (error) {
        if (error instanceof EpEnvelopeError) return refuse(error.code, error.message, undefined, outcome);
        return refuse("internal", "The computer could not confirm the reply.", undefined, outcome);
      }
      return () => {
        if (!dir) return;
        try { this.checkTarget(ctx, dir); }
        catch (error) {
          if (error instanceof EpEnvelopeError) refuse(error.code, error.message, undefined, outcome);
          throw error;
        }
      };
    });
  }

  /** The answer has no field for a package that cannot be used, so the log names it, once for the same problems. */
  private nameRefused(refused: readonly RefusedPackage[]): void {
    const said = refused.map(({ root, problems }) => new SkillPackageError(root, problems).message).join("\n");
    if (said && said !== this.refusedSaid) console.error(`Left out of the list of skill packages:\n${said}`);
    this.refusedSaid = said;
  }

  private onHost<T>(fn: () => T): T {
    try { return fn(); }
    catch (error) { return this.hostError(error, false); }
  }

  private hostError(error: unknown, writing: boolean): never {
    if (error instanceof EpEnvelopeError) throw error;
    if (isCommandFailure(error) && error.native?.code === "HOME_WRITE_PROTECTION")
      return refuse("internal", "The computer's Cotal folder needs repair before it can save skill changes.", undefined, writing ? "unknown" : "not-executed");
    console.error("The computer could not complete a skills request:", error);
    return refuse("internal", writing ? "The skill change could not be confirmed." : "The computer could not read the skill list or library.",
      undefined, writing ? "unknown" : "not-executed");
  }

  private cursor(caller: string, after: string): string {
    const data = Buffer.from(after, "utf8");
    const tag = createHmac("sha256", this.cursorKey).update(caller).update("\0").update(data).digest();
    return Buffer.concat([tag, data]).toString("base64url");
  }

  private readCursor(caller: string, cursor: string): string {
    const after = Buffer.from(cursor, "base64url").subarray(32).toString("utf8");
    const expected = this.cursor(caller, after);
    if (!after || expected.length !== cursor.length || !timingSafeEqual(Buffer.from(expected), Buffer.from(cursor)))
      return refuse("bad-request", "This page cursor does not belong to this caller and computer.");
    return after;
  }
}

function validSelectionPins(change: SelectionChange): boolean {
  const isName = (value: string) => /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value);
  const pins = [...(change.add ?? []), ...(change.operatingModel ? [change.operatingModel] : [])];
  return pins.every((pin) => isName(pin.package) && /^[0-9A-Za-z.-]+$/.test(pin.version) &&
    (!("role" in pin) || isName(pin.role)) && (!("only" in pin) || !pin.only || pin.only.every(isName))) &&
    (change.remove ?? []).every(({ package: name, skill }) => isName(name) && (skill === undefined || isName(skill)));
}
