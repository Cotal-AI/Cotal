import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { BUILT_IN_PACKAGES, isExtensionPathSpec } from "@cotal-ai/workspace";

/** A registry operand naming a package that the CLI already provides. */
export function builtInExtension(spec: string | undefined): string | undefined {
  const name = spec?.match(/^(@cotal-ai\/[^/@]+)(?:@[^/]*)?$/)?.[1];
  return name && Object.hasOwn(BUILT_IN_PACKAGES, name) ? name : undefined;
}

/** The compatibility add is specific to web, including a local directory with that package name. */
export function builtInWebAdd(spec: string | undefined): "@cotal-ai/web" | undefined {
  const web = "@cotal-ai/web";
  if (!spec || !Object.hasOwn(BUILT_IN_PACKAGES, web)) return undefined;
  if (!isExtensionPathSpec(spec)) return builtInExtension(spec) === web ? web : undefined;
  try {
    const metadata = JSON.parse(readFileSync(resolve(spec, "package.json"), "utf8")) as { name?: unknown } | null;
    return metadata?.name === web ? web : undefined;
  } catch {
    // Leave unreadable or invalid metadata for the normal installation/usage diagnostics.
    return undefined;
  }
}
