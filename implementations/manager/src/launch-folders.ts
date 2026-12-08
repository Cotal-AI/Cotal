import { mkdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeSecretFileAtomic } from "@cotal-ai/core";
import { z } from "zod";

/** How many folders a Manager keeps. A seat started in one more drops the folder used longest ago. */
export const LAUNCH_FOLDERS_MAX = 512;

const launchFoldersFile = z.strictObject({
  version: z.literal("cotal-launch-folders/v1"),
  instanceId: z.string().min(1).max(256),
  folders: z.array(z.string().min(1).max(4096)).max(LAUNCH_FOLDERS_MAX),
});

/**
 * The canonical folders one Manager instance started a seat in on its host, least recently used
 * first. The file outlives the seat and the Manager process, so `list-files` and `read-file` reach a
 * stopped seat's folder. A file another instance wrote is that instance's, and this one starts empty.
 */
export class LaunchFolders {
  private folders: string[] | undefined;

  constructor(private readonly where: () => { root: string; space: string; instanceId: string }) {}

  private path(): string {
    const { root, space } = this.where();
    return join(root, ".cotal", "launch-folders", `${space}.json`);
  }

  private load(): string[] {
    if (this.folders) return this.folders;
    const path = this.path();
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      return (this.folders = []);
    }
    const parsed = launchFoldersFile.safeParse(JSON.parse(text));
    if (!parsed.success)
      throw new Error(`launch folders ${path}: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`).join("; ")}`);
    return (this.folders = parsed.data.instanceId === this.where().instanceId ? parsed.data.folders : []);
  }

  /** Whether this instance started a seat in `folder`, a canonical path. */
  has(folder: string): boolean {
    return this.load().includes(folder);
  }

  /** Record the canonical form of `cwd` before a seat starts there. Throws when it cannot be
   *  resolved or written, so the launch is refused rather than leaving a folder its owner cannot read. */
  record(cwd: string): void {
    const folder = realpathSync(cwd);
    const current = this.load();
    if (current.at(-1) === folder) return;
    const next = [...current.filter((f) => f !== folder), folder].slice(-LAUNCH_FOLDERS_MAX);
    const path = this.path();
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeSecretFileAtomic(path, `${JSON.stringify({ version: "cotal-launch-folders/v1", instanceId: this.where().instanceId, folders: next })}\n`);
    this.folders = next;
  }
}
