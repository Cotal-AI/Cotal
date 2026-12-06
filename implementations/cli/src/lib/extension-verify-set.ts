import { extensionsManifestPath, loadExtensionsManifest, provenance, saveExtensionsManifest } from "@cotal-ai/workspace";
import type { ExtensionInstallRequest } from "../commands/ext.js";
import { acceptStagedEntry } from "./extension-verify-entry.js";
import { runVerifyPool, takeStageEntry } from "./extension-verify-pool.js";

/**
 * Verify a set of staged extensions in child processes that run side by side. A child imports its package and checks it as the
 * serial verifier did, but writes nothing and prints its entry. This process then accepts the entries in request order, so a later
 * package collides with an earlier one exactly as before, and writes the manifest once. If any child fails, or the pass is
 * interrupted, the manifest is not written: the stage keeps the manifest it had.
 */
export async function verifyStagedSet(
  requests: readonly ExtensionInstallRequest[],
  invocation: readonly string[],
  parent: { readonly ownerConfig: string; readonly nonce: string; readonly pid: number },
  interrupted: () => boolean,
): Promise<{ readonly closing: string[]; readonly interrupted: boolean }> {
  const [file, ...argv] = invocation;
  const jobs = requests.map(request => ({ argv: [...argv, "ext", "__stage-verify-entry", request.pkg, request.spec, parent.ownerConfig, parent.nonce, String(parent.pid), request.source ?? "operator"] }));
  const env = { ...process.env, COTAL_SKIP_CONNECTOR_SEED: "1" };
  const outcome = await runVerifyPool(file!, jobs, { env, interrupted });
  if (outcome.interrupted) return { closing: [], interrupted: true };
  const last = outcome.failed ?? requests.length - 1;
  const closing: string[] = [];
  let current = loadExtensionsManifest().extensions;
  const written: string[] = [];
  for (let index = 0; index <= last; index++) {
    const result = outcome.results[index]!;
    const pkg = requests[index]!.pkg;
    if (result.stderr) process.stderr.write(result.stderr);
    if (result.status !== 0) throw new Error(`extension set verification failed for ${pkg}: ${result.stderr || result.error || result.status}`);
    try {
      const { entry, rest } = takeStageEntry(result.stdout, pkg);
      current = acceptStagedEntry(requests[index]!, entry, current);
      if (rest.trim()) closing.push(rest.trimEnd());
      written.push(`${pkg}@${current.find(row => row.pkg === pkg)!.version}`);
    } catch (error) {
      throw new Error(`extension set verification failed for ${pkg}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  saveExtensionsManifest({ extensions: current });
  for (const name of written) provenance.wrote(`extensions manifest (+${name})`, extensionsManifestPath());
  return { closing, interrupted: false };
}
