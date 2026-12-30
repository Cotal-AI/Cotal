import { resolve, join } from "node:path";
import { rejectionText, type Command, type ParsedArgs } from "@cotal-ai/core";
import {
  addPackage, CommandFailure, exportPackage, isExactVersion, jsonFlag, parsePackageReference, plainFlag,
  presentationOf, readLibrary, readLocalPackage, removePackage, SkillPackageError, writeResult, type RefusedPackage,
} from "@cotal-ai/workspace";

const modes = [
  { name: "list", summary: "List packages on this computer", example: "cotal library list" },
  { name: "search", positionals: "<words>", summary: "Find packages by name, description or skill", example: "cotal library search review" },
  { name: "check", positionals: "<folder>", summary: "Check a package folder", example: "cotal library check ./review-skills" },
  { name: "add", positionals: "<folder>", summary: "Copy a package into this library", example: "cotal library add ./review-skills" },
  { name: "remove", positionals: "<name[@version]>", summary: "Remove an added package from this library", example: "cotal library remove review-skills" },
  { name: "export", positionals: "<name[@version]> <folder>", summary: "Copy a package out of this library", example: "cotal library export review-skills ./copies" },
] as const;

/** The first problems of a package that cannot be used, on one line. */
function refusedLine({ name, version, source, problems }: RefusedPackage): string {
  const shown = problems.slice(0, 3).map(({ path, problem }) => path === undefined ? problem : `${path}: ${problem}`).join("; ");
  return `${name}${version === undefined ? "" : `@${version}`} (${source}) cannot be used: ${shown}${problems.length > 3 ? `; and ${problems.length - 3} more` : ""}`;
}

async function library(args: ParsedArgs): Promise<void> {
  const [mode = "list", ...words] = args.positionals;
  const modeExists = modes.some(({ name }) => name === mode);
  const valid = mode === "search" ? words.some((word) => word.trim()) : words.length === (mode === "list" ? 0 : mode === "export" ? 2 : 1);
  if (!modeExists || !valid) throw new CommandFailure("refused", "USAGE_INVALID", "use `cotal library --help` for the package commands and their arguments");
  const presentation = presentationOf(args.values);
  try {
    const [first, second] = words;
    if (mode === "search" || mode === "list") {
      const terms = words.join(" ").toLowerCase().split(/\s+/).filter(Boolean);
      const library = readLibrary();
      const packages = library.packages.filter(({ package: pkg }) => {
        const text = [pkg.name, pkg.description, pkg.displayName, ...pkg.keywords, ...pkg.skills.flatMap(({ name, description }) => [name, description]), pkg.operatingModel?.purpose].join(" ").toLowerCase();
        return terms.every((term) => text.includes(term));
      });
      const refused = library.refused.filter(({ name }) => terms.every((term) => name.includes(term)));
      writeResult(presentation, { command: "library", target: null, result: { packages, refused } }, (found) => {
        const lines = [...found.packages.map(({ package: pkg, source }) => `${pkg.name}@${pkg.version} (${source}): ${pkg.description}`), ...found.refused.map(refusedLine)];
        return { sections: [{ title: "Skill library", blocks: [{ kind: "lines", lines: lines.length ? lines : ["No packages match."] }] }] };
      });
      return;
    }
    const reference = mode === "remove" || mode === "export" ? parsePackageReference(first!) : undefined;
    if (reference?.skill || reference?.version !== undefined && !isExactVersion(reference.version)) throw new CommandFailure("refused", "USAGE_INVALID", "name a package, optionally with an exact version");
    const packages = mode === "remove" ? removePackage(reference!.package, reference!.version)
      : [mode === "check" ? readLocalPackage(resolve(first!)).package : mode === "add" ? addPackage(first!) : exportPackage(reference!, second!)];
    const path = mode === "export" ? join(resolve(second!), packages[0]!.name) : mode === "remove" ? null : resolve(first!);
    const title = { check: "Package is valid", add: "Package added", remove: "Package removed from library", export: "Package exported" }[mode as "check" | "add" | "remove" | "export"];
    writeResult(presentation, { command: "library", target: path === null ? null : { path }, result: { operation: mode, packages, path } }, (row) => ({ sections: [{ title, blocks: [{ kind: "lines", lines: [...row.packages.map((pkg) => `${pkg.name}@${pkg.version}`), ...(row.path === null ? [] : [row.path])] }] }] }));
  } catch (error) {
    if (error instanceof CommandFailure) throw error;
    if (error instanceof SkillPackageError) {
      throw new CommandFailure("refused", "SCHEMA_INVALID", `Cotal cannot use the package at ${error.root}: ${error.problems.map(({ path, problem }) => `${path ?? error.root}: ${problem}`).join("; ")}`, {
        target: { path: error.root }, native: { detail: { problems: error.problems } },
      });
    }
    throw new CommandFailure("failed", "OPERATION_FAILED", rejectionText(error));
  }
}

export const libraryCommand: Command = {
  kind: "command", name: "library", group: "Agents", summary: "Find and manage local skill packages",
  prepareMeshTarget: false, reads: true, outputs: ["json", "plain"], flags: [jsonFlag, plainFlag], positionals: "[<command> …]",
  examples: ["list", "search", "add"].map((name) => modes.find((mode) => mode.name === name)!).map(({ example, summary }) => ({ command: example, note: summary })),
  subcommands: modes.map(({ name, summary, example, ...mode }) => ({ name, summary, examples: [{ command: example, note: summary }], flagNames: [jsonFlag.name, plainFlag.name], usage: `cotal library ${name}${"positionals" in mode ? ` ${mode.positionals}` : ""}`, outputs: ["json", "plain"], reads: true })),
  run: library,
};
