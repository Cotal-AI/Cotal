import { findSubcommand, type Command, type FlagSpec, type Subcommand } from "@cotal-ai/core";
import { GLOBAL_FLAGS, windowsShellWord } from "@cotal-ai/workspace";
import { HISTORY_LIMIT_FLAGS } from "./commands/history-limit.js";
import { metadataPositionals } from "./lib/command-path.js";
import { shellWord } from "./lib/endpoint-errors.js";
import { TYPOGRAPHIC_OPTION } from "./lib/leading-flags.js";

/** Whether the invoked mode declares a structured output, so it reports every outcome by the 0 to 5
 *  table: the subcommand `first` selects, else the command's bare form. */
export function structured(cmd: Command, first: string | undefined): boolean {
  const sub = findSubcommand(cmd, first);
  return ((sub ? sub.outputs : cmd.outputs) ?? []).some((mode) => mode === "json" || mode === "ndjson");
}

/** Whether `args` ask `cmd` for JSON before any `--`: `--json`, `-j`, or `-j` in a short option group
 *  before any value-taking option. The mode is the first positional after skipping declared values. */
export function asksForJson(cmd: Command, args: readonly string[]): boolean {
  if (!structured(cmd, metadataPositionals(cmd, args).positionals[0]?.value)) return false;
  const shorts = new Map(cmd.flags?.flatMap((flag) => flag.short ? [[flag.short, flag.type] as const] : []));
  const end = args.indexOf("--");
  return (end === -1 ? args : args.slice(0, end)).some((word) => {
    if (word === "--json" || word === "-j") return true;
    if (!/^-[^-]/.test(word)) return false;
    let json = false;
    for (const ch of word.slice(1)) {
      const type = shorts.get(ch);
      if (type === undefined || type === "string") break;
      if (ch === "j") json = true;
    }
    return json;
  });
}

/** The refusal for a named or short option typed with a typographic dash pasted from
 *  typeset text, as `\u2013\u2013json`, naming it with hyphens; undefined when `word` is no such option. */
export function typographicOption(word: string, names: ReadonlySet<string>, flags: readonly FlagSpec[] = []) {
  const typed = TYPOGRAPHIC_OPTION.exec(word);
  if (!typed) return undefined;
  const [, name, value] = typed;
  const long = names.has(name!);
  const flag = flags.find((flag) => long ? flag.name === name : flag.short === name);
  if (!long && !flag) return undefined;
  const option = `${long ? "--" : "-"}${name}`;
  const spelling = value === undefined ? option : `${option}=${value}`;
  const message = `${word} starts with a typographic dash, so it is not an option`;
  const correction = value === undefined ? option : flag?.type === "string" ? `--${flag.name}=${shellWord(value)}` : undefined;
  return { message, spelling, flagName: flag?.name, remedy: correction && `type the option with hyphens: ${correction}` };
}

export function typographicOptions(cmd: Command, flagNames?: readonly string[]) {
  const names = new Set<string>([...(flagNames ?? (cmd.flags ?? []).map((flag) => flag.name)), ...GLOBAL_FLAGS, "help"]);
  const flags: FlagSpec[] = [...(cmd.flags ?? []), { name: "help", short: "h", type: "boolean" }];
  return (word: string) => typographicOption(word, names, flags);
}

/** Identify seed before recovery, even when a typographic maintenance flag precedes it. */
export function extSeedSubcommand(cmd: Command, words: readonly string[]): Subcommand | undefined {
  if (cmd.name !== "ext") return undefined;
  const seed = findSubcommand(cmd, "seed");
  if (!seed) return undefined;
  const end = words.indexOf("--");
  const names = new Set(seed.flagNames);
  const scope = words.filter((word, index) => (end !== -1 && index >= end) || !typographicOption(word, names));
  return metadataPositionals(cmd, scope).positionals[0]?.value === "seed" ? seed : undefined;
}

/** An option the parser would misread without an error: a short option written `-c=value`, which
 *  takes `=value` as its value, or a declared option typed with a typographic dash pasted from typeset
 *  text, which is read as a positional. */
export function misspelledOption(cmd: Command, rest: readonly string[], flagNames: readonly string[] | undefined): { message: string; remedy?: string } | undefined {
  const recognize = typographicOptions(cmd, flagNames);
  const positionals = new Set(metadataPositionals(cmd, rest).positionals.map(({ index }) => index));
  for (const [index, word] of rest.entries()) {
    if (word === "--") return undefined;
    const previous = rest[index - 1];
    if (previous !== undefined && cmd.flags?.some((flag) => flag.type === "string" && (previous === `--${flag.name}` || previous === `-${flag.short}`))) continue;
    const short = /^-([^-=])=(.*)$/su.exec(word);
    const flag = short && cmd.flags?.find((item) => item.short === short[1] && item.type === "string");
    if (short && flag) {
      const value = short[2]!;
      const windows = process.platform === "win32";
      const common = windows ? windowsShellWord(value) : undefined;
      const quoted = windows ? common ?? `'${value.replaceAll("'", "''")}'` : shellWord(value);
      const long = `--${flag.name}=${quoted}`;
      const correction = value.startsWith("-") ? long : `-${short[1]} ${quoted} or ${long}`;
      return { message: `${word} gives -${short[1]} the value "=${value}"`, remedy: `write ${correction}${windows && common === undefined ? " in PowerShell" : ""}` };
    }
    const typed = positionals.has(index) ? recognize(word) : undefined;
    if (typed?.flagName && typed.flagName !== "help" && (cmd.name === "ext" || cmd.name === "endpoint" || cmd.name === "history" || cmd.name === "service" || cmd.name === "doctor")) {
      const { positionals: modes } = metadataPositionals(cmd, rest, { optionSpelling: (arg) => recognize(arg)?.spelling });
      const sub = findSubcommand(cmd, modes[0]?.value);
      const nested = cmd.name === "endpoint" && sub ? findSubcommand(sub, modes[1]?.value) : undefined;
      const selected = nested ?? sub;
      const accepted = selected ? selected.flagNames : cmd.flagNames;
      if (cmd.name === "history" && sub?.name === "clear" && HISTORY_LIMIT_FLAGS.some((name) => name === typed.flagName))
        return { message: typed.message, remedy: `omit --${typed.flagName} from \`history clear\` and keep the other arguments. Use it with \`history limit\` to change retention` };
      if (accepted && !accepted.includes(typed.flagName)) {
        // The one `doctor` flag outside the bare check is the repair, which `doctor auth` takes.
        if (cmd.name === "doctor") return { message: typed.message, remedy: typed.remedy ? `run \`cotal doctor auth --${typed.flagName}\` with any other option you gave` : `--${typed.flagName} takes no value; leave it out to run the check` };
        if (cmd.name === "ext" || (cmd.name === "endpoint" && sub?.name === "check"))
          return { message: typed.message, remedy: `omit this option; \`cotal ${cmd.name}${sub ? ` ${sub.name}` : ""}\` does not take --${typed.flagName}` };
        // Dropping a target or read limit can change the operation. Point to scoped help instead.
        if ((cmd.name === "endpoint" && (sub || !modes.length)) || (cmd.name === "history" && sub) || (cmd.name === "service" && sub?.name === "status")) {
          const path = [cmd.name, sub?.hidden ? undefined : sub?.name, nested?.name].filter(Boolean).join(" ");
          return { message: typed.message, remedy: `see the options for this operation with \`cotal help ${path}\`` };
        }
      }
    }
    if (typed && typed.flagName === "plain" && asksForJson(cmd, rest))
      return { message: typed.message, remedy: "omit the mistyped plain option" };
    if (typed) return typed;
  }
  return undefined;
}
