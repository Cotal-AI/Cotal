/**
 * The Manager's `prepare-dir` command and the folder sources `status` lists (SPEC §9). Job records
 * ride this instance's executor credential, the one credential that holds its keys in the space's
 * job bucket.
 */
import { EpEnvelopeError, isStreamNotFound, prepareDirBucket, rejectionText, type EpCaller } from "@cotal-ai/core";
import { FolderSourceCatalog, type ManagerFolderSourceStatus } from "./folder-source-catalog.js";
import { PrepareDirJobs, type PrepareDirAnswer, type PrepareDirRequest } from "./prepare-dir-jobs.js";
import { PrepareDirStore, type JobBucketConnection } from "./prepare-dir-store.js";
import type { Manager } from "./manager.js";
import type { ManagerConfig } from "./manager-config.js";
import type { ManagerParts } from "./manager-parts.js";
import type { ManagerStartState } from "./manager-start-state.js";

/** What {@link PrepareDir} reads from the Manager, at each use. */
export interface PrepareDirDeps {
  installedExtensions: () => boolean;
}

export function prepareDirDeps(m: Manager): PrepareDirDeps {
  return { installedExtensions: () => m["installedExtensions"] };
}

export class PrepareDir {
  readonly sources: FolderSourceCatalog;
  #jobs?: Promise<PrepareDirJobs>;

  constructor(
    private readonly config: Readonly<ManagerConfig>,
    deps: PrepareDirDeps,
    private readonly parts: Pick<ManagerParts, "brokerTransport" | "seatLaunch">,
    private readonly state: ManagerStartState,
  ) {
    this.sources = new FolderSourceCatalog(deps.installedExtensions, () => this.config.expectedConnectorGeneration);
  }

  /** Boot: fail every job this instance left running. A failure is logged, and each later request
   *  starts again, so a job bucket that `cotal up` adds to a running space is used without a restart. */
  async start(): Promise<void> {
    if (!this.usesHostDirectories()) return;
    await this.started().catch((error) => console.error(`! prepare-dir is refused until its jobs start: ${this.startFailure(error)}`));
  }

  /** Refuses as `list-dir` does where this Manager cannot use its host's folders. */
  async submit(caller: EpCaller, args: Record<string, unknown>): Promise<PrepareDirAnswer> {
    this.parts.seatLaunch.assertHostDirectoryExecution();
    let jobs: PrepareDirJobs;
    try {
      jobs = await this.started();
    } catch (error) {
      if (isStreamNotFound(error)) return { state: "refused", reason: "unavailable", detail: this.startFailure(error) };
      throw new EpEnvelopeError("unavailable", `prepare-dir jobs could not start on this Manager: ${this.startFailure(error)}`, undefined, "not-executed");
    }
    const request: PrepareDirRequest = { caller, requestKey: args.requestKey as string, source: args.source as string, parent: args.parent, args: args.args };
    return jobs.submit(request);
  }

  /** The `status.folderSources` rows: none where `prepare-dir` refuses by execution mode. */
  async folderSources(): Promise<ManagerFolderSourceStatus[]> {
    return this.usesHostDirectories() ? this.sources.statuses() : [];
  }

  private started(): Promise<PrepareDirJobs> {
    const instanceId = this.state.managerInstanceId!;
    const connection: JobBucketConnection = (fn) => this.state.auth || this.config.remoteAuthority
      ? this.parts.brokerTransport.withEndpointServeExecutor(({ nc }) => fn(nc))
      : this.parts.brokerTransport.withOpenServeConnection(({ nc }) => fn(nc));
    return this.#jobs ??= PrepareDirJobs.start({
      store: PrepareDirStore.open(connection, this.config.space, instanceId), instanceId, sources: this.sources, parents: this.parts.seatLaunch,
    }).catch((error: unknown) => {
      this.#jobs = undefined;
      throw error;
    });
  }

  private startFailure(error: unknown): string {
    return isStreamNotFound(error)
      ? `this space has no prepare-dir job store (${prepareDirBucket(this.config.space)}) because it was set up before prepare-dir existed; \`cotal up\` on the computer that hosts the space adds it`
      : rejectionText(error);
  }

  private usesHostDirectories(): boolean {
    try {
      this.parts.seatLaunch.assertHostDirectoryExecution();
      return true;
    } catch {
      return false;
    }
  }
}
