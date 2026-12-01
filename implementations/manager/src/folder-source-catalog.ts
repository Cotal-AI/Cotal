/**
 * The folder sources a Manager can use for `prepare-dir`, and the rows `status` lists for them. On
 * the published binary a source comes from the installed extensions manifest and is imported on first
 * use, as a seat's runtime is; a library composition uses only what its root registered.
 */
import { registry, rejectionText, type FolderSource, type FolderSourceArg } from "@cotal-ai/core";
import { manifestExtensionNames, materializeFromManifest } from "@cotal-ai/workspace";

const KIND = "folder-source";
/** How long `status` waits for one source's availability check. */
const AVAILABILITY_WITHIN_MS = 3_000;

/** One source as `status` lists it, for a launcher to build its form from. */
export interface ManagerFolderSourceStatus {
  name: string;
  args: FolderSourceArg[];
  availability: { state: "available" } | { state: "tool-missing"; tool: string } | { state: "unavailable"; detail: string };
}

export class FolderSourceCatalog {
  constructor(private readonly installedExtensions: () => boolean, private readonly expectedGeneration: () => string) {}

  /** The named source, or `undefined` when none is installed or registered under that name. A source
   *  the manifest lists that fails to import throws. */
  async find(name: string): Promise<FolderSource | undefined> {
    return this.names().includes(name) ? this.load(name) : undefined;
  }

  /** Every source {@link find} finds, with its arguments and whether it works on this computer. */
  async statuses(): Promise<ManagerFolderSourceStatus[]> {
    return Promise.all(this.names().map(async (name) => {
      let source: FolderSource;
      try {
        source = await this.load(name);
      } catch (error) {
        return { name, args: [], availability: { state: "unavailable" as const, detail: `the source could not be loaded: ${rejectionText(error)}` } };
      }
      return { name, args: source.args.map(({ name, required, label }) => ({ name, required, label })), availability: await availabilityOf(source) };
    }));
  }

  private async load(name: string): Promise<FolderSource> {
    if (!this.installedExtensions()) return registry.resolve<FolderSource>(KIND, name);
    return materializeFromManifest<FolderSource>({ kind: KIND, name }, { expectedGeneration: this.expectedGeneration() });
  }

  private names(): string[] {
    return this.installedExtensions() ? manifestExtensionNames(KIND) : registry.all<FolderSource>(KIND).map((source) => source.name).sort();
  }
}

async function availabilityOf(source: FolderSource): Promise<ManagerFolderSourceStatus["availability"]> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<"late">((resolve) => { timer = setTimeout(() => resolve("late"), AVAILABILITY_WITHIN_MS); timer.unref(); });
  try {
    const seen = await Promise.race([source.availability(), late]);
    if (seen === "late") return { state: "unavailable", detail: `the source did not report its availability within ${AVAILABILITY_WITHIN_MS / 1000} seconds` };
    if (seen.available) return { state: "available" };
    return seen.reason === "tool-missing" ? { state: "tool-missing", tool: seen.tool } : { state: "unavailable", detail: seen.detail };
  } catch {
    return { state: "unavailable", detail: "the source's availability check failed" };
  } finally {
    clearTimeout(timer);
  }
}
