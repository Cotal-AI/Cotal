import { randomUUID } from "node:crypto";
import {
  appendRequestLog, ChannelTagStoreUnavailable, policyLogFits, readRequestLog, type LogBinding, type RequestLogHistory,
} from "./channel-tag-log-broker.js";
import {
  finished, policyHeadDocuments, policyTransition, type Built,
} from "./channel-tag-policy-head.js";
import type { RegistrationHead } from "./channel-tag-store.js";
import { parsePolicyChangeDocument, policyDocumentLocator, policyDocumentName, readPolicyChangeDocument } from "./policy-change-document.js";
import type { PolicyStores } from "./policy-store-broker.js";

export type PolicyHeadStore = Readonly<{ log: LogBinding; policy: PolicyStores }>;
export type PolicyPosition = { readonly incarnation: string; readonly sequence: number };
export type PolicyWriteBuild<T = undefined> = (head: RegistrationHead, documents: Readonly<Record<string, Uint8Array>>, observation: T) => Built;
export type PolicyWriteReads = (head: RegistrationHead) => readonly string[];
export type PolicyWriteResult = Exclude<Built, { status: "next" }> | { status: "landed"; head: RegistrationHead; position: PolicyPosition }
  | { status: "unproved" | "moved" | "unknown" | "unavailable" | "full" }
  | { status: "unobserved"; cause: unknown };
export type PolicyRead = { status: "read"; head: RegistrationHead; position: PolicyPosition; documents: Readonly<Record<string, Uint8Array>>; points: Readonly<RequestLogHistory["points"]> }
  | { status: "unavailable" };

const position = (store: PolicyHeadStore, history: RequestLogHistory): PolicyPosition => ({
  incarnation: store.log.placement.incarnation, sequence: history.snapshot?.revision ?? 0,
});

async function readNamed(store: PolicyHeadStore, names: readonly string[]): Promise<Readonly<Record<string, Uint8Array>> | "unavailable"> {
  const found = await store.policy.readDocuments([...new Set(names)]);
  return found.status === "read" ? found.documents : "unavailable";
}

function newNames(previous: RegistrationHead, next: RegistrationHead): string[] {
  const held = new Set(policyHeadDocuments(previous));
  return policyHeadDocuments(next).filter(name => !held.has(name));
}

function newInputNames(previous: RegistrationHead, built: Extract<Built, { status: "next" }>): string[] {
  const previousChanges = new Set(Object.keys(previous.cut?.changes ?? {})), names: string[] = [];
  for (const bytes of Object.values(built.documents)) {
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    const document = parsePolicyChangeDocument(value), input = document.inputs;
    if (input !== undefined && !previousChanges.has(`policychange.${document.changeId}`)) names.push(policyDocumentName(document.changeId, input));
  }
  return names;
}

/** Reads skip a closed change, so an entry says that it is closed only when its document is finished. The transition check holds an entry whose bytes stay the same. */
function openMatchesDocuments(store: PolicyHeadStore, previous: RegistrationHead, next: RegistrationHead, documents: Readonly<Record<string, Uint8Array>>): boolean {
  return Object.entries(next.cut?.changes ?? {}).every(([key, entry]) => {
    if (previous.cut?.changes[key]?.document.sha256 === entry.document.sha256) return true;
    const read = readPolicyChangeDocument(documents, entry.document, { space: next.space, incarnation: store.log.placement.incarnation,
      changeId: key.slice("policychange.".length), kind: entry.kind, revision: entry.revision });
    if (read.status !== "read" || entry.open === finished(read.document)) return false;
    const document = read.document;
    if (document.kind === "end-membership") return document.keys[0]?.person === entry.person;
    if (document.kind !== "start" || previous.cut?.changes[key]) return true;
    const people = new Set(document.keys.map(row => row.person));
    return Object.entries(previous.cut?.changes ?? {}).every(([name, row]) => row.kind !== "end-membership" || !row.open
      || next.cut?.changes[name]?.later === (row.later || (row.person !== undefined && people.has(row.person) ? true : undefined)));
  });
}

async function proveBuiltDocuments(store: PolicyHeadStore, previous: RegistrationHead, built: Extract<Built, { status: "next" }>) {
  for (const [name, bytes] of Object.entries(built.documents)) {
    const stored = await store.policy.putDocument(name, bytes);
    if (stored !== "stored") return "unproved" as const;
  }
  const names = [...new Set([...newNames(previous, built.head), ...newInputNames(previous, built)])];
  const first = await readNamed(store, names);
  if (first === "unavailable") return "unproved" as const;
  for (const name of names) {
    const bytes = first[name];
    let actual: string;
    try { actual = bytes === undefined ? "" : policyDocumentLocator(name.split(".")[1] ?? "", bytes).sha256; }
    catch { return "unproved" as const; }
    if (bytes === undefined || actual !== name.split(".")[2]) return "unproved" as const;
  }
  return openMatchesDocuments(store, previous, built.head, first) ? "proved" as const : "unproved" as const;
}

async function classifyUnknown(store: PolicyHeadStore, sent: RequestLogHistory, id: string) {
  let current: RequestLogHistory;
  try { current = await readRequestLog(store.log); } catch { return { status: "unknown" as const }; }
  const wanted = `${store.log.placement.incarnation}:${id}`, at = (sent.points.at(-1)?.seq ?? 0) + 1;
  // After compaction the log alone cannot classify an entry older than the point before the checkpoint.
  const found = current.points.find(point => point.seq === at);
  if (found?.id === wanted) return { status: "landed" as const };
  if (found !== undefined) return { status: "moved" as const };
  return { status: "unknown" as const };
}

async function observeHead<T>(input: { observe: (head: RegistrationHead) => Promise<T>; build: PolicyWriteBuild<T> }, head: RegistrationHead,
  documents: Readonly<Record<string, Uint8Array>>): Promise<Built | { status: "unobserved"; cause: unknown }> {
  let observed: T;
  try { observed = await input.observe(head); }
  catch (cause) { return { status: "unobserved", cause }; }
  return input.build(head, documents, observed);
}

/** Stores documents first and appends one policy head on the exact retained-log position it read. */
export function writePolicyHead<T>(store: PolicyHeadStore, input: { reads: PolicyWriteReads; observe: (head: RegistrationHead) => Promise<T>; build: PolicyWriteBuild<T>; admitted?: () => boolean }): Promise<PolicyWriteResult>;
export function writePolicyHead(store: PolicyHeadStore, input: { reads: PolicyWriteReads; observe?: undefined; build: PolicyWriteBuild; admitted?: () => boolean }): Promise<PolicyWriteResult>;
export async function writePolicyHead<T>(store: PolicyHeadStore, input: { reads: PolicyWriteReads; admitted?: () => boolean } & (
  { observe?: undefined; build: PolicyWriteBuild } | { observe: (head: RegistrationHead) => Promise<T>; build: PolicyWriteBuild<T> }
)): Promise<PolicyWriteResult> {
  for (let collision = 0; collision < 8; collision++) {
    let history: RequestLogHistory;
    try { history = await readRequestLog(store.log); }
    catch (error) { if (error instanceof ChannelTagStoreUnavailable) return { status: "unavailable" }; throw error; }
    const head = history.snapshot?.head;
    if (head === undefined) return { status: "unavailable" };
    const documents = await readNamed(store, input.reads(head));
    if (documents === "unavailable") return { status: "unavailable" };
    const built = input.observe === undefined ? input.build(head, documents, undefined) : await observeHead(input, head, documents);
    if (built.status !== "next") return built;
    const kind = policyTransition(head, built.head);
    if (kind === undefined) throw new Error("ChannelTagTransitionUnproved: invalid policy successor");
    if (!policyLogFits(store.log, history, built.head, kind)) return { status: "full" };
    if (await proveBuiltDocuments(store, head, built) !== "proved") return { status: "unproved" };
    const id = randomUUID();
    let result: Awaited<ReturnType<typeof appendRequestLog>>;
    try { result = await appendRequestLog(store.log, history, built.head, { kind, epoch: store.log.epoch }, id, undefined, undefined, input.admitted); }
    catch (error) { if (error instanceof ChannelTagStoreUnavailable) return { status: "unavailable" }; throw error; }
    const written = { incarnation: store.log.placement.incarnation, sequence: (history.points.at(-1)?.seq ?? 0) + 1 };
    if (result === "landed") return { status: "landed", head: built.head, position: written };
    if (result === "unavailable") return { status: "unavailable" };
    if (result === "unknown") {
      const classified = await classifyUnknown(store, history, id);
      if (classified.status === "landed") return { status: "landed", head: built.head, position: written };
      if (classified.status === "unknown") return classified;
    }
  }
  return { status: "moved" };
}

export async function readPolicy(store: PolicyHeadStore): Promise<PolicyRead> {
  let history: RequestLogHistory;
  try { history = await readRequestLog(store.log); }
  catch (error) { if (error instanceof ChannelTagStoreUnavailable) return { status: "unavailable" }; throw error; }
  const head = history.snapshot?.head;
  if (head === undefined) return { status: "unavailable" };
  const documents = await readNamed(store, policyHeadDocuments(head));
  return documents === "unavailable" ? { status: "unavailable" } : { status: "read", head, position: position(store, history), documents, points: history.points };
}
