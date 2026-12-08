import { fallbackOf } from "@cotal-ai/workspace";

/** A manual update of a release that did not start on this computer says so first, then goes on: the person asked. */
export function reportEarlierFallback(version: string, rt: { env: NodeJS.ProcessEnv; out(line: string): void }): void {
  if (rt.env.COTAL_AUTO_UPDATE === "1") return;
  const earlier = fallbackOf(version);
  if (!earlier) return;
  rt.out(`Cotal ${earlier.version} did not start on this computer before (${earlier.reason}). Installing it again; if it still cannot start, Cotal goes back to ${earlier.to ?? "the previous version"} again.`);
}
