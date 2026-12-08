import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { assertValidChannel, displayLabelBucket, displayLabelStream, DISPLAY_LABEL_KEY_PREFIX, isConcreteChannel } from "@cotal-ai/core";
import type { NatsConnection } from "@nats-io/transport-node";
import { displayCmd } from "./self-exec.js";

/** Read the stopped clone before the broker has a chance to skip or modify a damaged stream. */
export function hasDisplayLabelFiles(store: string, account: string, stream: string): boolean {
  let path = store;
  for (const component of ["jetstream", account, "streams", stream]) {
    path = join(path, component);
    try {
      if (!lstatSync(path).isDirectory()) throw new Error(`expected a directory at ${path}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw new Error(`${stream}: display label store could not be read: ${(error as Error).message}`, { cause: error });
    }
  }
  return true;
}

/** The broker answered and what it holds fails a check: not a failed connect, read or timeout. */
export class DisplayLabelVerdict extends Error {}

/** The broker answered the read of the label stream with a JSON error, or without a state. It is not a verdict:
 *  nothing is deleted. `code` and `description` are the broker's own; `closing` is the same refusal ended as a
 *  command that does not clear it ends one. */
export class BrokerAnsweredError extends Error {
  constructor(message: string, readonly code?: number, readonly errCode?: number, readonly description?: string, options?: ErrorOptions) { super(message, options); }
  closing(ending: "started" | "removed"): BrokerAnsweredError {
    return new BrokerAnsweredError(`${this.message}; nothing was ${ending}; this release has no command that clears it`, this.code, this.errCode, this.description, { cause: this });
  }
}

/** The refusal for the broker's own JSON error answer to the read of the label stream. */
export function brokerErrorAnswer(name: string, failure: { code?: number; err_code?: number; description?: string }): BrokerAnsweredError {
  return new BrokerAnsweredError(`${name}: the broker answered the read of the label stream with an error: ${failure.description} (code ${failure.code}, error code ${failure.err_code})`, failure.code, failure.err_code, failure.description);
}

/** Refuse a label stream whose broker reports lost messages. Only the INFO request that asks for deleted
 *  details carries the loss record; the plain one does not. */
export async function assertNoLostLabels(nc: NatsConnection, space: string, timeout: number): Promise<void> {
  const name = displayLabelStream(space);
  const reply = await nc.request(`$JS.API.STREAM.INFO.${name}`, JSON.stringify({ deleted_details: true }), { timeout });
  const info = JSON.parse(reply.string()) as { state?: { lost?: { msgs?: unknown[] | null } }; error?: { code?: number; err_code?: number; description?: string } };
  const failure = info.error;
  if (failure) throw brokerErrorAnswer(name, failure);
  if (!info.state) throw new BrokerAnsweredError(`${name}: the broker answered the read of the label stream without a state`);
  if (info.state.lost !== undefined) throw new DisplayLabelVerdict(`${name}: the broker reports lost messages in the label stream, so its history cannot be read in full`);
}

/** Prove that the retained rows are all under concrete channel keys. */
export async function validateStoredLabelSubjects(nc: NatsConnection, space: string, messages: number, timeout: number): Promise<void> {
  const name = displayLabelStream(space);
  const prefix = `$KV.${displayLabelBucket(space)}.${DISPLAY_LABEL_KEY_PREFIX}`;
  const seen = new Set<string>();
  let count = 0;
  for (let offset = 0; count < messages; offset = seen.size) {
    const reply = await nc.request(`$JS.API.STREAM.INFO.${name}`, JSON.stringify({ subjects_filter: ">", offset }), { timeout });
    const page = JSON.parse(reply.string()) as { state?: { subjects?: Record<string, number> }; error?: unknown };
    if (page.error || !page.state?.subjects) throw new Error(`${name}: broker did not return label subjects`);
    for (const [subject, rows] of Object.entries(page.state.subjects)) {
      const channel = subject.slice(prefix.length);
      if (!subject.startsWith(prefix) || !isConcreteChannel(channel) || seen.has(subject) || !Number.isSafeInteger(rows) || rows < 1)
        throw new Error(`${name}: unexpected or duplicate stored label subject`);
      try { assertValidChannel(channel); }
      catch { throw new Error(`${name}: stored label subject is not a valid concrete channel`); }
      seen.add(subject);
      count += rows;
    }
    if (seen.size === offset || count > messages) throw new Error(`${name}: broker did not account for all stored label rows`);
  }
}

/** An interrupted restore of an earlier release: its commit intent records no label cut. */
export function isEarlierReleaseIntent(journal: { readonly state: string; readonly launch?: { readonly [key: string]: unknown } }): boolean {
  return journal.state === "commit-intent" && journal.launch?.displayLabelCut === undefined;
}

/** Whether the stopped target holds files for the space's label stream in any account, read from its
 *  directory listing alone. */
export function labelFilesListed(targetPath: string, space: string): boolean {
  let accounts: string[];
  try { accounts = readdirSync(join(targetPath, "jetstream")); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
  return accounts.some((account) => hasDisplayLabelFiles(targetPath, account, displayLabelStream(space)));
}

/** What the refusals of {@link assertNoMaintenanceBroker} say about their caller: what its command did not do, and how a
 *  person runs it again. */
export interface BrokerCheckCaller { ending: "started" | "removed"; again: string }

/** `cotal up`'s words for that check. */
export const startsStack = (): BrokerCheckCaller => ({ ending: "started", again: `\`${displayCmd()} up\`` });
