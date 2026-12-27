import { randomBytes } from "node:crypto";
import { ARTIFACTS_CAPABILITY, ARTIFACTS_READ_CAPABILITY, canonicalJson, mintLifecycleUid, type SecretStore } from "@cotal-ai/core";
import { spaceKey } from "@cotal-ai/workspace";

/** One unlaunched enrollment. Its token and request survive an unanswered host call together. */
interface PendingEnrollment<T> {
  v: 1;
  requestId: string;
  lifecycleUid: string;
  actorToken: string;
  input: T;
}

/** A launch's target without its label, which only names the agent for people: another release may label the same
 *  start differently. Throws on a target that is no object or a label that is no text, so a damaged target matches none. */
export function unlabelled<T extends { label?: unknown }>(target: T): Omit<T, "label"> {
  if (target === null || typeof target !== "object" || Array.isArray(target)) throw new Error("the launch target is not an object");
  const { label, ...rest } = target;
  if (label !== undefined && (typeof label !== "string" || !label)) throw new Error("the target's label is not a name");
  return rest;
}

type FileTarget = { capabilities?: readonly string[] };
const FILES = [undefined, ARTIFACTS_READ_CAPABILITY, ARTIFACTS_CAPABILITY];
const filesOf = (target: FileTarget): number => Math.max(0, ...(target.capabilities ?? []).map((token) => FILES.indexOf(token)));

/** A target with this file permission in place of its own. A list that is left empty is no list. */
function withFiles<T extends object>(target: T, files: number): T {
  const { capabilities = [], ...rest } = target as T & FileTarget, token = FILES[files];
  const list = [...capabilities.filter((held) => !FILES.includes(held)), ...(token === undefined ? [] : [token])];
  return { ...rest, ...(list.length ? { capabilities: list } : {}) } as T;
}

type LaunchAuthority = { target: { label?: unknown } & FileTarget; [field: string]: unknown };
const authorityText = (authority: LaunchAuthority): string => canonicalJson({ ...authority, target: unlabelled(authority.target) });

/** A manager's pending actor is replayed only for the same owner, spawner and launch authority.
 * A retry supplies fresh served-spawn authorization without replacing this enrollment's token.
 * With `filesByDefault` the launch took its file permission from its spawner, who may hold less by now: the same
 * launch then goes on with the lesser of the saved and the wanted one, and the record says so before it is sent. */
export async function pendingEnrollment<T extends { target: object }>(args: {
  store: SecretStore;
  space: string;
  instanceId: string;
  actor: string;
  input: T;
  authority: LaunchAuthority;
  filesByDefault?: boolean;
}): Promise<{ key: string; record: PendingEnrollment<T>; created: boolean }> {
  const key = `manager/enrollments/${spaceKey(args.space)}/${args.instanceId}/${args.actor}.json`;
  const authority = canonicalJson(JSON.parse(JSON.stringify(args.authority)));
  // Before anything is stored: a record that no launch can match or send would hold the name for good.
  const wanted = authorityText(JSON.parse(authority));
  const input = JSON.parse(JSON.stringify(args.input)) as T;
  canonicalJson(input);
  const candidate = {
    v: 1 as const,
    requestId: `enroll${mintLifecycleUid()}`,
    lifecycleUid: mintLifecycleUid(),
    actorToken: randomBytes(32).toString("base64url"),
    input,
  };
  const encoded = JSON.stringify({ ...candidate, authority });
  const created = await args.store.create(key, encoded);
  const saved = await args.store.get(key);
  if (saved === undefined) throw new Error(`pending enrollment for "${args.actor}" disappeared before it could be read`);
  let record: PendingEnrollment<T> & { authority: string };
  try { record = JSON.parse(saved) as typeof record; }
  catch { throw new Error(`pending enrollment for "${args.actor}" is unreadable; refusing to replace its token`); }
  if (record === null || typeof record !== "object" || record.v !== 1 || !/^enroll[a-z0-9]{26,32}$/.test(record.requestId) ||
      !/^[a-z0-9]{26,32}$/.test(record.lifecycleUid) || !/^[A-Za-z0-9_-]{43}$/.test(record.actorToken))
    throw new Error(`pending enrollment for "${args.actor}" is invalid; refusing to replace its token`);
  let held: string | undefined;
  try { held = typeof record.authority === "string" ? authorityText(JSON.parse(record.authority)) : undefined; } catch { /* Unreadable, it matches none. */ }
  if (args.filesByDefault && held !== undefined) {
    const before = JSON.parse(record.authority) as LaunchAuthority, now = JSON.parse(authority) as LaunchAuthority;
    const files = Math.min(filesOf(before.target), filesOf(now.target));
    const at = (from: LaunchAuthority): LaunchAuthority => ({ ...from, target: withFiles(from.target, files) });
    if (authorityText(at(before)) === authorityText(at(now))) {
      if (files !== filesOf(before.target)) {
        record = { ...record, input: { ...record.input, target: withFiles(record.input.target, files) }, authority: canonicalJson(at(before)) };
        await args.store.put(key, JSON.stringify(record));
      }
      held = wanted;
    }
  }
  if (held === undefined || held !== wanted)
    throw new Error(`the name "${args.actor}" is held by this manager's earlier enrollment with different launch authority. Retry the original persona and caller, then stop the launched agent before changing its authority`);
  // Validate JSON before any saved request is sent. A corrupt record must never become a new request.
  canonicalJson(record.input);
  return { key, record, created };
}
