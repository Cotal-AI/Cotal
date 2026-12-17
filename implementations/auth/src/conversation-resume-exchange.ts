import { assertLifecycleToken, canonicalJson, type ConversationGrant } from "@cotal-ai/core";
import { assertWithinSpawnerGrant, exchangeScope, readAgentExchangeRow, SpawnerGrantRefusal } from "./ledger.js";

function canonicalResumeGrant(grant: ConversationGrant): string {
  const { scope, allowSubscribe, allowPublish } = grant;
  if (![scope, allowSubscribe, allowPublish].every((list) => Array.isArray(list) && list.every((entry) => typeof entry === "string")))
    return canonicalJson(grant);
  return canonicalJson({ ...grant, scope: [...scope].sort(), allowSubscribe: [...allowSubscribe].sort(), allowPublish: [...allowPublish].sort() });
}

/** Confirm an existing approval without issuing, changing or extending a credential. */
export async function checkConversationResumeExchange(dir: string, owner: string, actor: string, actorToken: string, value: unknown, readRouting: () => Promise<{ enabled: boolean }>) {
  const resume = value as { v?: unknown; lifecycleUid?: unknown; grant?: ConversationGrant } | null;
  const bad = { status: 400, body: { error: "invalid conversation resume request" } };
  if (!resume || Object.keys(resume).length !== 3 || resume.v !== 1 || typeof resume.lifecycleUid !== "string" || !resume.grant ||
      !/^pa_[a-z2-7]{26}$/.test(actor)) return bad;
  const lifecycleUid = resume.lifecycleUid;
  try { assertLifecycleToken(lifecycleUid); } catch { return bad; }
  const refused = { status: 401, body: { v: 1, lifecycleUid, status: "refused" } };
  try {
    if (readAgentExchangeRow(dir, owner, actor, actorToken)?.lifecycleUid !== lifecycleUid) return refused;
  } catch { return refused; }
  let live: NonNullable<ReturnType<typeof readAgentExchangeRow>>;
  let issued: string[];
  try {
    const { enabled } = await readRouting();
    const row = readAgentExchangeRow(dir, owner, actor, actorToken);
    if (row?.lifecycleUid !== lifecycleUid) return refused;
    live = row;
    assertWithinSpawnerGrant(dir, live, "exchange", enabled);
    issued = exchangeScope(dir, live, enabled);
  } catch (error) {
    if (error instanceof SpawnerGrantRefusal) return refused;
    return { status: 503, body: { error: "conversation resume check unavailable" } };
  }
  if (canonicalResumeGrant(resume.grant) !== canonicalResumeGrant({
    scope: issued, role: live.role ?? null, allowSubscribe: live.allowSubscribe, allowPublish: live.allowPublish, subscribe: [], endpoints: [],
  })) return refused;
  return { status: 200, body: { v: 1, lifecycleUid, status: "resumed" } };
}
