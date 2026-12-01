/**
 * Folder sources: plugins that set up a folder for the Manager's `prepare-dir`, such as a clone or
 * a worktree. A source self-registers on import as an {@link Extension} of kind `"folder-source"`,
 * as a runtime provider does. The Manager decides which paths are allowed and checks the
 * folder before and after a source runs; a source never does.
 */
import type { Extension } from "./registry.js";

const SOURCE_REFUSAL_REASONS = ["tool-missing", "access-refused", "ref-not-found", "unreachable", "folder-not-empty", "source-failed"] as const;

/** Why a source refused, as it throws it in a {@link FolderSourceRefusal}. */
export type SourceRefusalReason = (typeof SOURCE_REFUSAL_REASONS)[number];

/** Every reason a `prepare-dir` caller can see: a source's own, then the ones only the Manager
 *  decides. */
export const PREPARE_DIR_REASONS = Object.freeze([...SOURCE_REFUSAL_REASONS, "unavailable", "path-not-allowed", "timed-out"] as const);
export type PrepareDirReason = (typeof PREPARE_DIR_REASONS)[number];

/** One argument a source takes, as `status` lists it for a launcher to build its form from. */
export interface FolderSourceArg {
  readonly name: string;
  readonly required: boolean;
  readonly label: string;
}

/** A request's arguments by {@link FolderSourceArg.name}. A caller may paste a token into one, so
 *  they are never logged or stored. */
export type FolderSourceArgs = Readonly<Record<string, string>>;

export type FolderSourceAvailability =
  | { readonly available: true }
  | { readonly available: false; readonly reason: "tool-missing"; readonly tool: string }
  | { readonly available: false; readonly reason: "unavailable"; readonly detail: string };

export interface FolderSource extends Extension {
  readonly kind: "folder-source";
  readonly args: readonly FolderSourceArg[];
  /** Whether the source works on this computer. */
  availability(): Promise<FolderSourceAvailability>;
  /** The one folder name `prepare` produces under the parent. Pure, so the Manager can check
   *  and record it before anything runs. Throws on malformed arguments, with a message that does
   *  not contain them. */
  target(args: FolderSourceArgs): string;
  /** Produce exactly `parent/target`, or reuse a folder already there when the source decides it
   *  is the same thing. Throws {@link FolderSourceRefusal} for a refusal the caller sees. */
  prepare(request: { parent: string; target: string; args: FolderSourceArgs; signal: AbortSignal }): Promise<{ path: string; reused: boolean }>;
  /** Undo what `prepare` left at `path`, after a failure or a Manager restart. It works from
   *  the folder alone, because the Manager never keeps the arguments. */
  abandon(request: { path: string; signal: AbortSignal }): Promise<void>;
}

/** What a source throws when it refuses. `detail` is short and never contains the arguments or the
 *  tool's own output, which can echo a URL with a token in it: a source builds it from what it
 *  knows, such as an exit code, and a fixed message. `source-failed` is a failure that is not a
 *  refusal, such as a tool exiting for an unknown cause or a full disk. */
export class FolderSourceRefusal extends Error {
  constructor(readonly reason: SourceRefusalReason, readonly detail: string) {
    if (!(SOURCE_REFUSAL_REASONS as readonly string[]).includes(reason)) {
      throw new TypeError(`${JSON.stringify(reason)} is not a reason a folder source can refuse with`);
    }
    super(`${reason}: ${detail}`);
    this.name = "FolderSourceRefusal";
  }
}
