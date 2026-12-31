import { lstatSync, mkdirSync, rmdirSync } from "node:fs";
import { basename, join } from "node:path";
import { assertLifecycleToken, DEV_OWNER, ensureDirNoSymlink, ownedSeatHomeDir, rejectionText, writeSecretFileAtomic } from "@cotal-ai/core";
import { resumeLabelSchema as label, seatRecordPath } from "@cotal-ai/workspace";
import { z } from "zod";
import { readOwnedPrivateFile } from "./owned-private-file.js";
import { HeldSeatRecordError, parseSeatRecordText, type SeatRecordV2 } from "./resume.js";

/** One agent lifecycle and whose it is. `owner` comes from the launch's checked sign-in only. */
export interface SeatHomeHolder {
  connector: string;
  space: string;
  name: string;
  owner: string;
  lifecycleUid: string;
}

/** An agent isn't started, because its private folder isn't proved to be its owner's. */
export class SeatHomeRefusal extends Error {
  constructor(name: string, reason: string) {
    super(`agent "${name}" was not started: ${reason}`);
  }
}

/** Whose folder it is. The Manager writes it, outside the folder. */
const homeRecord = z.strictObject({
  version: z.literal("cotal-seat-home/v1"),
  connector: label,
  space: label,
  name: label,
  owner: z.string(),
  /** The lifecycle that used the folder last. */
  lifecycleUid: z.string(),
  /** The folder, from the Manager's root. */
  path: z.string(),
  /** False from before the folder is made until it is there. */
  made: z.boolean(),
});
type HomeRecord = z.infer<typeof homeRecord>;

/** An owner's folder as its records name it, from the Manager's root. */
const homeReference = (connector: string, home: string): string => [".cotal", connector, basename(home)].join("/");

function look(root: string, holder: SeatHomeHolder) {
  const { connector, space, name, owner, lifecycleUid } = holder;
  if (owner === DEV_OWNER) throw new Error("a space without user sign-in keeps no owner's folder");
  assertLifecycleToken(lifecycleUid);
  const home = ownedSeatHomeDir(root, connector, space, name, owner);
  const file = join(ensureDirNoSymlink(root, ".cotal", "seat-homes", connector), `${basename(home)}.json`);
  const own = { version: "cotal-seat-home/v1" as const, connector, space, name, owner, path: homeReference(connector, home) };
  const found = lstatSync(home, { throwIfNoEntry: false });
  if (found && !found.isDirectory()) throw new SeatHomeRefusal(name, `${home} is not a folder.`);
  return {
    home, there: found !== undefined, record: readHomeRecord(file, own),
    write: (made: boolean) => writeSecretFileAtomic(file, `${JSON.stringify({ ...own, lifecycleUid, made } satisfies HomeRecord)}\n`),
  };
}

/** Undefined when there is none. One that can't be read, or that names anything else than `own`, proves nothing. */
function readHomeRecord(file: string, own: Omit<HomeRecord, "lifecycleUid" | "made">): HomeRecord | undefined {
  if (lstatSync(file, { throwIfNoEntry: false }) === undefined) return undefined;
  const refuse = (reason: string) => new SeatHomeRefusal(own.name, `the record of its private folder, ${file}, ${reason}. The folder was not opened.`);
  const text = readOwnedPrivateFile(file);
  if (text === undefined) throw refuse("is not a private file of this user");
  let record: HomeRecord;
  try { record = homeRecord.parse(JSON.parse(text)); } catch { throw refuse("can't be read"); }
  for (const key of Object.keys(own) as (keyof typeof own)[]) if (record[key] !== own[key]) throw refuse(`names another ${key}`);
  return record;
}

/**
 * The private folder for a lifecycle that starts now. The first one makes it new and empty, and each later one of the
 * same agent name and owner goes on in it. A folder without a record may be anybody's: the start is refused and nothing
 * in the folder is opened. The caller holds the agent's name.
 */
export function startSeatHome(root: string, holder: SeatHomeHolder): string {
  const { home, there, record, write } = look(root, holder);
  if (there && !record)
    throw new SeatHomeRefusal(holder.name, `${home} already exists and there is no record of whose it is. It was not opened. Move it away or choose another name.`);
  if (!there || !record?.made) {
    write(false);
    // The record of an interrupted start covers only the empty folder that start made.
    try {
      if (there) rmdirSync(home);
      ensureDirNoSymlink(root, ".cotal", holder.connector);
      mkdirSync(home, { mode: 0o700 });
    } catch (error) {
      throw new SeatHomeRefusal(holder.name, `its private folder ${home} could not be made new and empty: ${rejectionText(error)}`);
    }
  }
  write(true);
  return home;
}

/** The private folder for a lifecycle that goes on, after a restart, a wake or a stop: the one it began in, or a refusal. */
export function continueSeatHome(root: string, holder: SeatHomeHolder): string {
  const { home, there, record } = look(root, holder);
  if (!record) throw new SeatHomeRefusal(holder.name, "there is no record of its private folder.");
  if (record.lifecycleUid !== holder.lifecycleUid) throw new SeatHomeRefusal(holder.name, "a later agent of this name has used its private folder since.");
  if (!there || !record.made) throw new SeatHomeRefusal(holder.name, `its private folder ${home} is gone.`);
  return home;
}

const OWNER_HOME_RECORD = "cotal-seat-record/v3";

/** The seat record of an agent in its owner's folder. In the file it is version 3: a version 2 record and the folder. A
 *  Manager that doesn't know the version holds the record, so it neither starts, wakes nor ends the agent. */
export type OwnerSeatRecord = SeatRecordV2 & { ownerHome: string };

function checkedOwnerRecord(root: string, space: string, name: string, value: Record<string, unknown>): OwnerSeatRecord {
  const { ownerHome, ...rest } = value, path = seatRecordPath(root, space, name);
  const record = parseSeatRecordText(path, space, name, JSON.stringify({ ...rest, version: "cotal-seat-record/v2" })) as SeatRecordV2;
  const { identity, launch } = record.agent;
  if (identity.mode !== "user") throw new HeldSeatRecordError(path, "only an agent with a signed-in owner has an owner's folder");
  if (ownerHome !== homeReference(launch.connector, ownedSeatHomeDir(root, launch.connector, space, name, identity.owner)))
    throw new HeldSeatRecordError(path, "it names a folder that is not its owner's");
  return { ...record, ownerHome };
}

export function ownerSeatRecordText(root: string, record: OwnerSeatRecord): string {
  const checked = checkedOwnerRecord(root, record.agent.space, record.agent.name, { ...record });
  return `${JSON.stringify({ ...checked, version: OWNER_HOME_RECORD })}\n`;
}

export function parseOwnerSeatRecordText(root: string, space: string, name: string, text: string): OwnerSeatRecord {
  const value: unknown = JSON.parse(text);
  if (!value || typeof value !== "object" || (value as { version?: unknown }).version !== OWNER_HOME_RECORD)
    throw new HeldSeatRecordError(seatRecordPath(root, space, name), "unsupported version");
  return checkedOwnerRecord(root, space, name, value as Record<string, unknown>);
}
