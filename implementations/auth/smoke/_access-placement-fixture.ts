/**
 * Builders for the placement cells: the rows of one agent credential, measured the way a mint signs
 * it, so every size a cell asserts is the byte length of a real encoded credential.
 */
import { encodeUser } from "@nats-io/jwt";
import { createAccount, fromPublic } from "@nats-io/nkeys";
import {
  DEV_OWNER, chatHistDurable, chatStream, chatSubject, eventPayloadStream, eventPayloadSubject, nativeNkeySigner, newIdentity, permissionsFor,
  principalTags, type MintOpts, type MintPrincipal,
} from "@cotal-ai/core";
import type { ChannelRows, ChannelRowSet } from "../src/access-evaluator.js";
import type { PlacedLists, PlacementCheck } from "../src/access-placement.js";

export const SPACE = "placement";
export const UID = "u".repeat(26);
export const PR: MintPrincipal = { owner: DEV_OWNER, actor: "worker", connId: "conn0123456789abcdef", lifecycleUid: UID };

const account = createAccount();
const issuer = fromPublic(account.getPublicKey());
const signer = nativeNkeySigner(account.getSeed());
const subject = fromPublic(newIdentity().id);

export const NO_LISTS: PlacedLists = {
  allowSubscribe: [], literalSubscribe: [], denySubscribe: [], allowPublish: [], literalPublish: [], denyPublish: [], eventActors: [],
};

export const NO_ROWS: ChannelRowSet = { exact: [], literals: [], patterns: [], deny: [] };

export function rowsOf(read: Partial<ChannelRowSet>, post: Partial<ChannelRowSet> = {}): ChannelRows {
  return { read: { ...NO_ROWS, ...read }, post: { ...NO_ROWS, ...post }, eventActors: [] };
}

export const listsOf = (lists: Partial<PlacedLists>): PlacedLists => ({ ...NO_LISTS, ...lists });

export function permissionsOf(lists: PlacedLists, extra: MintOpts = {}): Record<string, unknown> {
  return permissionsFor("agent", SPACE, PR, { lifecycleUid: UID, ...lists, ...extra });
}

/** The bytes of the credential signed from these lists: the encoded JWT, the `chathist_` name inside it. */
export async function encodedBytes(lists: PlacedLists): Promise<number> {
  const jwt = await encodeUser("agent", subject, issuer, { ...permissionsOf(lists), tags: principalTags(PR.owner, PR.actor) }, { signer });
  return Buffer.byteLength(jwt, "utf8");
}

export const bytesOf = (lists: Partial<PlacedLists>): Promise<number> => encodedBytes(listsOf(lists));

export function boundAt(label: string, max: number, measure: PlacementCheck["measure"] = encodedBytes): PlacementCheck {
  return { label, max, measure };
}

export type RowLists = { readonly pubAllow: readonly string[]; readonly subAllow: readonly string[]; readonly subDeny: readonly string[]; readonly pubDeny: readonly string[] };

function sideOf(permissions: Record<string, unknown>, key: "pub" | "sub", side: "allow" | "deny"): string[] {
  const value = permissions[key];
  if (typeof value !== "object" || value === null) throw new Error(`permissions carry no ${key}`);
  const list: unknown = Reflect.get(value, side);
  if (list === undefined) return [];
  if (!Array.isArray(list) || !list.every((item): item is string => typeof item === "string")) throw new Error(`${key}.${side} is not a list of strings`);
  return list;
}

export function rowsIn(lists: PlacedLists): RowLists {
  const permissions = permissionsOf(lists);
  return {
    pubAllow: sideOf(permissions, "pub", "allow"), pubDeny: sideOf(permissions, "pub", "deny"),
    subAllow: sideOf(permissions, "sub", "allow"), subDeny: sideOf(permissions, "sub", "deny"),
  };
}

export type NameRows = { readonly live: boolean; readonly history: boolean; readonly evpSubscribe: boolean; readonly evpCreates: number };

/** Which of one read name's rows a credential holds: the live row, the history create and the payload rows of an event channel. */
export function readRowsOf(lists: PlacedLists, name: string, payload?: { readonly owner: string; readonly actor: string }): NameRows {
  const rows = rowsIn(lists);
  const history = `$JS.API.CONSUMER.CREATE.${chatStream(SPACE)}.${chatHistDurable(PR.owner, PR.actor, UID)}.${chatSubject(SPACE, "*", "*", name)}`;
  const evp = payload === undefined ? undefined : eventPayloadSubject(SPACE, payload.owner, payload.actor);
  const creates = evp === undefined ? [] : rows.pubAllow.filter(row => row.startsWith(`$JS.API.CONSUMER.CREATE.${eventPayloadStream(SPACE)}.`) && row.endsWith(`.${evp}`));
  return {
    live: rows.subAllow.includes(chatSubject(SPACE, "*", "*", name)),
    history: rows.pubAllow.includes(history),
    evpSubscribe: evp !== undefined && rows.subAllow.includes(evp),
    evpCreates: creates.length,
  };
}
