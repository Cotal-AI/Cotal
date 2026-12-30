import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, statSync, writeSync, type Stats } from "node:fs";
import { hasDuplicateNames } from "@cotal-ai/core";
import { dryRunOutcome, DurationError, Journal, journalEntryKeyString, LangErrors, parseDuration, validate, type SimScript } from "@cotal-ai/lang";
import { codeSpan, CommandFailure, envelopeLine, exitCode, failureEnvelope, isCommandFailure, oneLine, presentationOf, recordOperationContext, recordOperationWarning, renderReport, shellPath, writeResult, type Presentation, type Report } from "@cotal-ai/workspace";
import { logLineText } from "./log-line.js";

interface OfflineValues {
  json?: boolean;
  plain?: boolean;
  handler?: string;
}

type InputKind = "workflow source" | "simulation results script";

function requireRegularFile(file: string, stat: Stats, input: InputKind): void {
  if (stat.isFile()) return;
  const kind = stat.isDirectory() ? "a directory" : stat.isFIFO() ? "a FIFO (named pipe)"
    : stat.isCharacterDevice() ? "a character device" : stat.isBlockDevice() ? "a block device"
    : stat.isSocket() ? "a socket" : "an unsupported file type";
  throw new CommandFailure("refused", "USAGE_INVALID", `the ${input} ${file} is ${kind}, not a ${input} file`, {
    target: { file }, remedy: `save the ${input === "workflow source" ? "program" : "JSON results script"} in a regular file and use that path instead`,
  });
}

function readRegularFile(file: string, input: InputKind): Buffer {
  try {
    requireRegularFile(file, statSync(file), input);
    // A path can be replaced after stat: opening must not wait for a FIFO's writer, and the
    // descriptor we read must still be a regular file. Never reopen the path for the read.
    const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      requireRegularFile(file, fstatSync(fd), input);
      return readFileSync(fd);
    } finally { closeSync(fd); }
  }
  catch (error) {
    if (isCommandFailure(error)) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    let link = false;
    try { link = lstatSync(file).isSymbolicLink(); } catch { /* the path itself is absent */ }
    const [refusal, cause] = code === "ENOENT"
      ? ["TARGET_NOT_FOUND", link ? "is a link whose target does not exist" : file === "-" && input === "workflow source" ? "does not exist; run reads its program from a file, and - does not mean standard input" : "does not exist"] as const
      : code === "EISDIR" ? ["USAGE_INVALID", `is a directory, not a ${input} file`] as const
      : code === "EACCES" || code === "EPERM" ? ["PERMISSION_DENIED", "is not readable with this user's permissions"] as const
      : ["TARGET_NOT_FOUND", `could not be read (${code ?? "unknown error"})`] as const;
    throw new CommandFailure("refused", refusal, `the ${input} ${file} ${cause}`, { target: { file }, remedy: `check that ${file} exists and this account can read it` });
  }
}

/** A workflow program's source, or the refusal every run verb gives a file it cannot read, that is
 *  empty or that is not UTF-8. A file it cannot read refuses naming the path and the cause: it is
 *  missing or a dangling link, not a regular file, or not readable. Symlinks to regular files work.
 *  `-` is a path here, not standard input. Pipes, including ones with a writer, are refused.
 *  A run's source must not be empty (the manager's `run-start` schema), so validate refuses that
 *  file as start does. Bytes that are not UTF-8 are refused rather than replaced, so the program a
 *  run records is the file's own text. */
export function sourceOf(file: string): string {
  const bytes = readRegularFile(file, "workflow source");
  if (bytes.length === 0) throw new CommandFailure("refused", "SCHEMA_INVALID", "the workflow source file is empty, and a run's source must not be empty", { target: { file }, remedy: `write the program into ${file}` });
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { throw new CommandFailure("refused", "SCHEMA_INVALID", "the workflow source file is not valid UTF-8, so it was not read as a program", { target: { file }, remedy: `save ${file} as UTF-8 text` }); }
}

function scriptOf(file: string | undefined): SimScript {
  if (file === undefined) return {};
  const bytes = readRegularFile(file, "simulation results script");
  if (bytes.length === 0) throw new CommandFailure("refused", "SCHEMA_INVALID", `the simulation results script ${file} is empty`, { target: { file }, remedy: `write a JSON results object into ${file}` });
  let text: string;
  // Strip only a leading encoding signature. BOMs inside JSON strings remain data.
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { throw new CommandFailure("refused", "SCHEMA_INVALID", "the simulation results script is not valid UTF-8, so it was not simulated", { target: { file }, remedy: `save ${file} as UTF-8 text` }); }
  let value: unknown;
  try { value = JSON.parse(text); }
  catch { throw new CommandFailure("refused", "SCHEMA_INVALID", `the simulation results script ${file} is not valid JSON`, { target: { file }, remedy: `save a JSON results object in ${file}` }); }
  const duplicate = hasDuplicateNames(text);
  if (duplicate.duplicate) throw new CommandFailure("refused", "SCHEMA_INVALID", `the simulation results script ${file} names ${JSON.stringify(duplicate.name)} twice in one object`, {
    target: { file }, remedy: "keep each key once. To give a step multiple sequential results, put them in an array under its key",
  });
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    const actual = value === null ? "null" : Array.isArray(value) ? "an array" : `a ${typeof value}`;
    throw new CommandFailure("refused", "SCHEMA_INVALID", `the simulation results script ${file} must be a top-level JSON object, not ${actual}`, {
      target: { file }, remedy: `save a JSON results object in ${file} and rerun the simulation. Use {} if no scripted results are needed`,
    });
  }
  const script = value as Record<string, unknown>;
  const fields = new Set(["turns", "asks", "checkpoints", "events", "clock", "faults"]);
  for (const [key, item] of Object.entries(script)) {
    if (!fields.has(key)) {
      const plural = `${key}s`;
      const name = JSON.stringify(key);
      throw new CommandFailure("refused", "SCHEMA_INVALID", `unknown simulation script field ${name} in the simulation results script ${file}`, {
        target: { file }, remedy: fields.has(plural)
          ? `replace ${name} in ${file} with "${plural}", then rerun the simulation`
          : `remove ${name} from ${file} or use a supported top-level key: ${[...fields].join(", ")}`,
      });
    }
    if (key === "faults" ? !Array.isArray(item) : !item || typeof item !== "object" || Array.isArray(item)) {
      const shape = key === "faults" ? "an array of fault objects" : key === "clock" ? "an object of clock settings"
        : `an object keyed by ${key === "checkpoints" ? "checkpoint" : "step"} name`;
      const actual = item === null ? "null" : Array.isArray(item) ? "an array" : `a ${typeof item}`;
      throw new CommandFailure("refused", "SCHEMA_INVALID", `${key} in the simulation results script ${file} must be ${shape}, not ${actual}`, {
        target: { file }, remedy: `replace ${key} in ${file} with ${shape}, then rerun the simulation`,
      });
    }
  }
  const clock = script.clock as Record<string, unknown> | undefined;
  const start = clock?.start;
  if (start !== undefined && (typeof start !== "number" || !Number.isFinite(start)))
    throw new CommandFailure("refused", "SCHEMA_INVALID", `clock.start in the simulation results script ${file} must be a finite number in milliseconds`, {
      target: { file }, remedy: `set clock.start in ${file} to a JSON integer such as 0 (without quotes), then rerun the simulation`,
    });
  // A start the clock cannot step from by whole milliseconds reports a successful simulation
  // with the delay lost: 9007199254740992 + 1ms rounds back to the start, so elapsedMs is 0.
  // Refuse it before simulation, naming the supported range.
  if (start !== undefined && typeof start === "number" && Number.isFinite(start) && !Number.isSafeInteger(start))
    throw new CommandFailure("refused", "SCHEMA_INVALID", `clock.start must be a safe integer in milliseconds so the clock can advance by whole milliseconds; ${start} cannot represent a one-millisecond step`, { target: { file }, remedy: `use a clock.start between -9007199254740991 and 9007199254740991 in ${file}, then rerun the simulation` });
  // A misspelled clock key is silently ignored: the simulator falls back to the 1m default,
  // so `clock.checkpoints` measures a delay the author never asked for. Refuse it before
  // simulation, naming the singular key when the typo is a plural of one.
  const clockFields = new Set(["start", "turn", "ask", "checkpoint", "wait"]);
  for (const key of Object.keys(clock ?? {})) {
    if (clockFields.has(key)) continue;
    const singular = key.endsWith("s") ? key.slice(0, -1) : undefined;
    const known = singular !== undefined && clockFields.has(singular) ? singular : undefined;
    throw new CommandFailure("refused", "SCHEMA_INVALID",
      `unknown clock field '${key}' in the simulation results script ${file}${known === undefined ? "" : `; use clock.${known} instead`}`,
      { target: { file }, remedy: known === undefined ? `remove clock.${key} from ${file}, then rerun the simulation` : `use clock.${known} in ${file} instead of clock.${key}, then rerun the simulation` });
  }
  for (const key of ["turn", "ask", "checkpoint", "wait"] as const) {
    const delay = clock?.[key];
    if (delay === undefined) continue;
    try {
      if (typeof delay === "string") { parseDuration(delay); continue; }
    } catch (error) {
      if (!(error instanceof DurationError)) throw error;
    }
    throw new CommandFailure("refused", "SCHEMA_INVALID", `clock.${key} in the simulation results script ${file} must be a duration string such as "5m"`, {
      target: { file }, remedy: `replace clock.${key} in ${file} with a quoted duration such as "5m", then rerun the simulation`,
    });
  }
  for (const [index, fault] of ((script.faults ?? []) as unknown[]).entries()) {
    const problem = faultProblem(fault);
    if (problem) throw new CommandFailure("refused", "SCHEMA_INVALID", `invalid scripted fault faults[${index}] in ${file}: ${problem}`, {
      target: { file }, remedy: `correct faults[${index}] in ${file}, then rerun the simulation`,
    });
  }
  for (const [name, entry] of Object.entries((script.checkpoints ?? {}) as Record<string, unknown>)) {
    for (const [index, result] of (Array.isArray(entry) ? entry : [entry]).entries()) {
      const problem = checkpointResultProblem(result);
      if (problem) {
        const path = `checkpoints.${name}${Array.isArray(entry) ? `[${index}]` : ""}`;
        const correction = problem.field === "status"
          ? `set ${path}.status in ${file} to "resolved" or "expired"`
          : `correct ${path} in ${file}`;
        throw new CommandFailure("refused", "SCHEMA_INVALID", `invalid scripted checkpoint '${name}' in ${file}: ${problem.message}`, {
          target: { file }, remedy: `${correction}, then rerun the simulation`,
        });
      }
    }
  }
  for (const [name, entry] of Object.entries((script.turns ?? {}) as Record<string, unknown>)) {
    for (const [index, result] of (Array.isArray(entry) ? entry : [entry]).entries()) {
      const path = `turns.${name}${Array.isArray(entry) ? `[${index}]` : ""}`;
      const problem = turnResultProblem(result);
      if (problem) {
        const field = problem.field === undefined ? path : `${path}.${problem.field}`;
        throw new CommandFailure("refused", "SCHEMA_INVALID", `invalid scripted turn '${name}' in ${file}: ${field} ${problem.message}`, {
          target: { file }, remedy: `correct ${field} in ${file}, then rerun the simulation`,
        });
      }
    }
  }
  return script as SimScript;
}

/** Why a scripted fault is not one the simulator can raise, or undefined. The simulator matches
 *  only `at` and raises only `kind`, so an entry that names no step, or carries a field the
 *  reader does not know, is refused here rather than simulated as if it were not there. */
function faultProblem(fault: unknown): string | undefined {
  if (!fault || typeof fault !== "object" || Array.isArray(fault)) return "a fault must be an object";
  const fields = fault as Record<string, unknown>;
  const known = new Set(["at", "kind", "code", "message"]);
  const unknown = Object.keys(fields).find((key) => !known.has(key));
  if (unknown !== undefined) return `unknown field '${unknown}'`;
  if (typeof fields.at !== "string" || !fields.at.length) return "at must name the step to fault";
  if (typeof fields.kind !== "string" || !fields.kind.length) return "kind must name the failure to raise";
  if (fields.code !== undefined && typeof fields.code !== "string") return "code must be a string";
  if (fields.message !== undefined && typeof fields.message !== "string") return "message must be a string";
  return undefined;
}

/** Why a scripted checkpoint result is not one `checkpoint()` can return, or undefined. The
 *  simulator reads only an `expired` status and takes any other entry as an answer, so a malformed
 *  one is refused here rather than simulated as resolved. */
function checkpointResultProblem(result: unknown): { message: string; field?: "status" } | undefined {
  if (!result || typeof result !== "object" || Array.isArray(result)) return { message: "a result must be an object" };
  const fields = result as Record<string, unknown>;
  if (fields.status !== "resolved" && fields.status !== "expired") return { message: 'status must be "resolved" or "expired"', field: "status" };
  if ("at" in fields) return { message: "at is stamped from virtual time and cannot be scripted" };
  const known = new Set(["status", "value", "by", "artifact"]);
  const unknown = Object.keys(fields).find((key) => !known.has(key));
  if (unknown !== undefined) return { message: `unknown field '${unknown}'` };
  if (fields.by !== undefined && typeof fields.by !== "string") return { message: "by must be a string" };
  if (fields.artifact !== undefined && typeof fields.artifact !== "string") return { message: "artifact must be a string" };
  return undefined;
}

/** Why a scripted turn result is not one `turn()` can return, or undefined. The simulator hands the
 *  entry to the program as it is, so invalid results are refused before simulation. */
function turnResultProblem(result: unknown): { field?: string; message: string } | undefined {
  if (!result || typeof result !== "object" || Array.isArray(result)) return { message: "must be an object" };
  const fields = result as Record<string, unknown>;
  if (fields.status !== "done" && fields.status !== "blocked" && fields.status !== "handoff") return { field: "status", message: 'must be "done", "blocked" or "handoff"' };
  if ("at" in fields) return { field: "at", message: "is stamped from virtual time and cannot be scripted" };
  const known = new Set(["status", "to", "note"]);
  const unknown = Object.keys(fields).find((key) => !known.has(key));
  if (unknown !== undefined) return { field: unknown, message: "is not a supported field" };
  if (fields.status === "handoff" && fields.to === undefined) return { field: "to", message: 'is required when status is "handoff"' };
  if (fields.to !== undefined) {
    if (fields.status !== "handoff") return { field: "to", message: 'is only allowed when status is "handoff"' };
    const to = fields.to as Record<string, unknown> | null;
    if (!to || typeof to !== "object" || Array.isArray(to) || typeof to.agent !== "string" || !to.agent.length || typeof to.persona !== "string"
      || (to.kind !== undefined && to.kind !== "spawned" && to.kind !== "participant")
      || (to.worktree !== undefined && typeof to.worktree !== "string") || (to.role !== undefined && typeof to.role !== "string"))
      return { field: "to", message: "must be an agent handle with string agent and persona fields" };
  }
  if (fields.note !== undefined && typeof fields.note !== "string") return { field: "note", message: "must be a string" };
  return undefined;
}

/** A static call-site inventory over the validator's AST, which includes parser locations. */
function callSites(ast: ReturnType<typeof validate>["ast"]): { call: string; line: number }[] {
  const pending: unknown[] = [ast];
  const sites: { call: string; offset: number; line: number }[] = [];
  while (pending.length) {
    const value = pending.pop();
    if (!value || typeof value !== "object") continue;
    if (Array.isArray(value)) { pending.push(...value); continue; }
    const node = value as Record<string, unknown>;
    if (node.type === "CallExpression" && node.callee && typeof node.callee === "object") {
      const callee = node.callee as Record<string, unknown>;
      const simple = callee.type === "Identifier" ? callee.name : undefined;
      const object = callee.object as Record<string, unknown> | undefined;
      const property = callee.property as Record<string, unknown> | undefined;
      const call = typeof simple === "string" ? simple : callee.type === "MemberExpression" && callee.computed === false
        && object?.type === "Identifier" && typeof object.name === "string" && property?.type === "Identifier" && typeof property.name === "string"
        ? `${object.name}.${property.name}` : "derived call";
      const { start, loc } = node as typeof ast;
      if (!loc) throw new Error("validated call is missing its source location");
      sites.push({ call, offset: start, line: loc.start.line });
    }
    for (const item of Object.values(node)) if (item && typeof item === "object") pending.push(item);
  }
  return sites.sort((a, b) => a.offset - b.offset).map(({ call, line }) => ({ call, line }));
}

type AstNode = Record<string, unknown>;

/** The lines on which a program itself asks that an agent may edit channel tags: a `spawn` whose
 *  persona is written in the program, in the call or in a constant, and lists `tags` in its
 *  `capabilities`. A saved persona's permissions are in its own file, which this does not read. A
 *  program this version cannot parse has no lines; whether it may start is the Manager's answer. */
export function channelTagRequests(source: string): number[] {
  let ast: ReturnType<typeof validate>["ast"];
  try { ast = validate(source).ast; }
  catch (error) {
    if (error instanceof LangErrors) return [];
    throw error;
  }
  const nodes: AstNode[] = [];
  const pending: unknown[] = [ast];
  while (pending.length) {
    const value = pending.pop();
    if (!value || typeof value !== "object") continue;
    if (!Array.isArray(value) && typeof (value as AstNode).type === "string") nodes.push(value as AstNode);
    pending.push(...Object.values(value));
  }
  const named = (node: unknown, name: string): boolean => {
    const { type, name: own, value } = node as AstNode;
    return type === "Identifier" ? own === name : type === "Literal" && value === name;
  };
  const asks = (persona: unknown): boolean => {
    const { type, properties } = persona as AstNode;
    return type === "ObjectExpression" && (properties as AstNode[]).some((property) => {
      const list = property.value as AstNode | undefined;
      return property.type === "Property" && property.computed === false && named(property.key, "capabilities")
        && list?.type === "ArrayExpression" && (list.elements as (AstNode | null)[]).some((item) => item?.type === "Literal" && item.value === "tags");
    });
  };
  const constants = nodes.filter((node) => node.type === "VariableDeclarator" && node.init && asks(node.init)).map((node) => node.id as AstNode);
  const lines = nodes.filter((node) => {
    if (node.type !== "CallExpression" || !named(node.callee, "spawn")) return false;
    const persona = (node.arguments as AstNode[])[0];
    return persona !== undefined && (asks(persona) || (persona.type === "Identifier" && constants.some((id) => named(id, persona.name as string))));
  }).map((node) => (node as unknown as { loc: { start: { line: number } } }).loc.start.line);
  return [...new Set(lines)].sort((a, b) => a - b);
}

/** What a person reads before or after they start such a program. */
export function channelTagRequestText(lines: readonly number[]): string {
  return `Asks for channel tag edits for an agent, on line${lines.length === 1 ? "" : "s"} ${lines.join(", ")}. The agent gets them only if you can edit channel tags yourself.`;
}

/** A language error's message as its paragraphs: the first is its code and title, the second its
 *  cause, and a later one may start with "Fix: ". */
function faultParts(error: unknown): { title: string; cause?: string; fix?: string } {
  const [title = "", cause, ...rest] = String((error as Error)?.message ?? error).split(/\n\s*\n/).map((p) => oneLine(p.trim().replace(/\s*\n\s*/g, " ")));
  const fix = rest.find((p) => p.startsWith("Fix: "))?.slice(5).split(/\. /)[0];
  return { title, ...(cause !== undefined ? { cause } : {}), ...(fix !== undefined ? { fix } : {}) };
}

/** Why a simulation did not complete. An L6xxx code is the simulator's: the script does not cover
 *  the program, and `target.step` names the step it stopped at. */
function simulationFailure(error: unknown, file: string, journal: Journal, presentation: Presentation, handler?: string): CommandFailure {
  const code = (error as { code?: unknown }).code;
  const native = typeof code === "string" && /^L[0-9]+$/.test(code) ? code : undefined;
  const failed = journal.entries().findLast((e) => e.state === "settled" && e.status === "failed" && e.error?.code === native);
  const step = failed === undefined ? undefined : journalEntryKeyString(failed);
  const { title, cause, fix } = faultParts(error);
  const why = (cause ?? title).replace(/\.$/, "");
  // A missing scripted result has no file to edit yet when no results file was passed: the
  // remedy names the file to save and the command that passes it to the simulator, instead of
  // only showing the result object. When a results file was passed, it names that file.
  const sourceWord = shellPath(file.startsWith("-") ? `./${file}` : file);
  const handlerArg = `${handler?.startsWith("-") ? "=" : " "}${shellPath(handler ?? "results.json")}`;
  const command = codeSpan(`cotal run simulate ${sourceWord} --handler${handlerArg}${presentation === "rich" ? "" : ` --${presentation}`}`);
  const rerun = handler !== undefined
    ? `add it to ${oneLine(handler)} and rerun with ${command}`
    : `save it in a results file, for example results.json, and rerun with ${command}`;
  const remedy = native?.startsWith("L6")
    ? `${fix ?? "script a result for that step; unscripted effects are not invented"}; ${rerun}`
    : fix;
  return new CommandFailure("failed", "OPERATION_FAILED", `the offline simulation did not complete: ${why.charAt(0).toLowerCase()}${why.slice(1)}`, {
    target: { file, ...(step !== undefined ? { step } : {}) }, ...(native !== undefined ? { native: { code: native } } : {}), ...(remedy !== undefined ? { remedy } : {}),
  });
}

/** Where and how a simulated program failed under its script. `step` is the step the journal
 *  records failing with the fault's code, or for L4007 the checkpoint whose expiry raised it, with
 *  that step's outcome. A fault from the program's own code has no step; `after` names the last
 *  step it settled. */
function programFailure(fault: Error & { code: string }, journal: Journal) {
  const settled = journal.entries().filter((e) => e.state === "settled");
  const failed = settled.findLast((e) => e.status === "failed" && e.error?.code === fault.code);
  const last = settled.at(-1);
  const expired = fault.code === "L4007" && last?.kind === "checkpoint" && (last.result as { outcome?: unknown } | null | undefined)?.outcome === "expired" ? last : undefined;
  const at = failed ?? expired;
  const { title, cause, fix } = faultParts(fault);
  return {
    code: fault.code, title: title.replace(/^L[0-9]+\s+/, ""), cause: cause ?? null, fix: fix ?? null,
    step: at === undefined ? null : journalEntryKeyString(at), stepOutcome: failed ? "failed" : expired ? "expired" : null,
    after: at === undefined && last !== undefined ? journalEntryKeyString(last) : null,
  };
}

/** Offline commands never resolve a mesh or execute a supplied JavaScript handler. */
export async function offlineWorkflow(mode: "validate" | "plan" | "simulate", file: string, values: OfflineValues): Promise<void> {
  const presentation = presentationOf(values);
  const source = sourceOf(file);
  let checked: ReturnType<typeof validate>;
  try { checked = validate(source, file); }
  catch (error) {
    if (!(error instanceof LangErrors)) throw error;
    // Every problem as the validator records it, so the fix is the same edit a hosted `run start`
    // refusal prints.
    const problems = error.errors.map((item) => ({ code: item.code, title: item.title, span: item.span, cause: item.cause, fix: item.fix }));
    const count = `${problems.length} problem${problems.length === 1 ? "" : "s"}`;
    const failure = new CommandFailure("refused", "SCHEMA_INVALID", `the workflow is not valid cotal-lang (${count})`, { target: { file }, native: { code: "LANG_INVALID", detail: error.errors.map((item) => ({ code: item.code, span: item.span })) } });
    const result = { kind: "workflow-validation", valid: false, problems };
    const view = (): Report => ({ sections: [
      { title: "Workflow not valid", blocks: [
        { kind: "fields", rows: [["File", file], ["Problems", String(problems.length)]] },
        ...problems.map((problem) => ({ kind: "lines" as const, lines: [{ text: `${problem.code} ${problem.title} (${problem.span.file}:${problem.span.line}:${problem.span.column})`, tone: "failed" as const }, `  ${problem.cause}`, `  fix: ${problem.fix}`] })),
        { kind: "lines", lines: [{ text: "Language validation only. No mesh, authority, runtime, application or broker message limit was checked.", tone: "hint" }] },
      ] },
    ] });
    if (presentation === "json") {
      recordOperationContext({ reportedFailure: { outcome: failure.outcome, code: failure.code } });
      process.exitCode = exitCode(failure.outcome, failure.code);
      process.stdout.write(envelopeLine({ ...failureEnvelope("run", failure), completeness: "complete", result }), (error) => {
        if (!error || (error as NodeJS.ErrnoException).code === "EPIPE") return;
        // The write callback runs before the binary's stdout error listener reports the error and exits.
        try { writeSync(2, `${renderReport(view(), "rich", process.stderr)}\n`); } catch { /* stderr failed too */ }
      });
    } else writeResult(presentation, { command: "run", target: { file }, result, failure }, view);
    return;
  }
  // A warning says what it found and how to fix it, as a problem does: L3021 on a literal list is a
  // fan-out the run will refuse, and a bare position told the author nothing about that.
  const warnings = checked.warnings.map((warning) => ({ code: warning.code, target: { file, span: warning.span }, message: `${warning.code} ${warning.title} (${warning.span.file}:${warning.span.line}:${warning.span.column}): ${warning.cause} Fix: ${warning.fix}` }));
  if (mode === "validate") {
    writeResult(presentation, { command: "run", target: { file }, result: { kind: "workflow-validation", valid: true, warnings: checked.warnings.map((item) => ({ code: item.code, title: item.title, span: item.span, cause: item.cause, fix: item.fix })) }, warnings }, () => ({ sections: [
      { title: "Workflow valid", blocks: [{ kind: "fields", rows: [["File", file], ["Warnings", String(warnings.length)]] }, { kind: "lines", lines: [{ text: "Language validation only. No mesh, authority, runtime, application or broker message limit was checked.", tone: "hint" }] }] },
      { title: "Next", blocks: [{ kind: "commands", items: [{ command: "cotal r plan <file>", description: "See validated static call sites" }, { command: "cotal r simulate <file> --handler <results.json>", description: "Exercise the program with explicit scripted results, offline" }] }] },
    ] }));
    return;
  }
  if (mode === "plan") {
    const calls = callSites(checked.ast);
    const channelTagEdits = channelTagRequests(source);
    writeResult(presentation, { command: "run", target: { file }, result: { kind: "workflow-plan", scope: "validated static call sites", calls, channelTagEdits }, warnings }, (result): Report => ({ sections: [
      { title: "Workflow plan", blocks: [{ kind: "fields", rows: [["File", file], ["Scope", result.scope]] }, result.calls.length ? { kind: "table", columns: [{ key: "line", label: "Line" }, { key: "call", label: "Call" }], rows: result.calls.map((item) => ({ line: String(item.line), call: { text: item.call, tone: "command" } })) } : { kind: "lines", lines: ["No call sites in this program."] }, ...(channelTagEdits.length ? [{ kind: "lines" as const, lines: [channelTagRequestText(channelTagEdits)] }] : []), { kind: "lines", lines: [{ text: "Source order, not an execution schedule. Branches, loop counts and runtime outcomes were not evaluated. No broker was contacted.", tone: "hint" }] }] },
    ] }));
    return;
  }
  const journal = new Journal({ run: "dry-run" });
  let report: Awaited<ReturnType<typeof dryRunOutcome>>;
  // A refused script or failed simulation keeps the validation warnings in its failure receipt.
  try { report = await dryRunOutcome(source, scriptOf(values.handler), { file, journal }); }
  catch (error) {
    for (const warning of warnings) recordOperationWarning(warning, { echo: presentation !== "json" });
    if (isCommandFailure(error)) throw error;
    throw simulationFailure(error, file, journal, presentation, values.handler);
  }
  // A program that fails under its script is a completed simulation, and the failure is its outcome.
  const failure = "fault" in report ? programFailure(report.fault, journal) : null;
  const result = { kind: "workflow-simulation", outcome: failure ? "failed" : "completed", failure, steps: "fault" in report ? null : report.steps, elapsedMs: report.elapsedMs, effects: report.effects, agents: report.agents, waits: report.waits, checkpoints: report.checkpoints, unusedScript: report.unusedScript, log: report.log };
  writeResult(presentation, { command: "run", target: { file }, result, warnings }, (r): Report => {
    const failed = r.failure;
    const outcome = !failed ? "completed" : failed.step !== null ? `failed at ${failed.step} (${failed.stepOutcome})` : failed.after !== null ? `failed after ${failed.after}` : "failed";
    return { sections: [
      { title: "Workflow simulated", blocks: [
        { kind: "fields", rows: [["File", file], ["Program outcome", outcome], ...(r.steps !== null ? [["Steps", String(r.steps)] as [string, string]] : []), ["Virtual time", `${r.elapsedMs} ms`], ["Unused script entries", String(r.unusedScript.length)]] },
        r.effects.length ? { kind: "table", columns: [{ key: "step", label: "Step" }, { key: "kind", label: "Effect" }, { key: "status", label: "Simulated result" }], rows: r.effects.map((effect) => ({ step: effect.step, kind: effect.kind, status: failed?.step === effect.step ? { text: `${failed.stepOutcome}, ${failed.code}`, tone: "failed" as const } : effect.status })) } : { kind: "lines", lines: ["No simulated effects."] },
        ...(failed ? [{ kind: "lines" as const, lines: [{ text: `${failed.code} ${failed.title}`, tone: "failed" as const }, ...(failed.cause !== null ? [`  ${failed.cause}`] : []), ...(failed.fix !== null ? [`  fix: ${failed.fix}`] : []), { text: "This failure is the program's own outcome under the script. Change the program, or script other results to simulate a different path.", tone: "hint" as const }] }] : []),
        { kind: "lines", lines: [{ text: "Scripted results only. No agents were launched and no broker was contacted. This does not establish live readiness.", tone: "hint" }] },
      ] },
      ...(r.log.length ? [{ title: "Log", blocks: [{ kind: "lines" as const, lines: r.log.map(logLineText) }] }] : []),
    ] };
  });
}
