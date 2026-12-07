import { writeSync } from "node:fs";
import { chatWildcard, type CompletionResult, type FlagSpec, type FlagValues, type ParsedArgs } from "@cotal-ai/core";
import { colorEnabled, CommandFailure, exitCode, inputDisabledByFlag, isCommandFailure, isConnectRefusal, jsonFlag, plainFlag, presentationOf, recordOperationSpace, writeStreamRecord, userViewAuth, targetFlags } from "@cotal-ai/workspace";
import { MeshView, openObserver } from "@cotal-ai/workspace/view";
import { spaceChoiceRemedy } from "../lib/choose-target.js";
import { completingFlagValue } from "../lib/completion.js";
import { connectOrThrow, userViewAuthOrExit } from "../lib/connect.js";
import { crossFolderRemedy, displayRemedy, hasMovedStackRemedy } from "../lib/self-exec.js";
import { watchSetupFailureRecords } from "../lib/stream-setup-failure.js";
import { recordTelemetryError, recordTelemetryFailure } from "../telemetry.js";
import { watchViews, type WatchFilter } from "../watch-data.js";
export type { WatchFilter } from "../watch-data.js";

export const watchFlags = [
  ...targetFlags,
  { name: "view", type: "string", value: "<view>", description: "feed, events, messages, roster, channels, waiting, dms or topology" },
  jsonFlag, plainFlag,
] as const satisfies readonly FlagSpec[];


/** The `--view` values as help names them, `feed` for the activity view. */
export function watchComplete(argv: string[]): CompletionResult {
  if (argv.slice(0, -1).includes("--")) return { items: [], directive: "nofiles" };
  const flag = completingFlagValue(argv, watchFlags);
  const attached = !flag && argv.at(-1)?.startsWith("--view=");
  if (flag?.name === "view" || attached) return {
    items: watchViews.map(view => ({ value: `${attached ? "--view=" : ""}${view === "activity" ? "feed" : view}` })), directive: "nofiles",
  };
  if (flag) return { items: [], directive: flag.completion === "files" ? "default" : "nofiles" };
  return { items: watchFlags.map((flag) => ({ value: `--${flag.name}`, description: flag.description })), directive: "nofiles" };
}

export function validateWatchArguments(args: ParsedArgs): void {
  presentationOf(args.values);
  const filter = args.values.view === "feed" ? "activity" : args.values.view ?? "activity";
  if (!watchViews.includes(filter as WatchFilter)) throw new CommandFailure("refused", "USAGE_INVALID", "watch --view takes feed, events, messages, roster, channels, waiting, dms or topology");
}

/** An invisible observer. Leaving this view never sends a control or stop request. */
export async function watch(args: ParsedArgs): Promise<void> {
  validateWatchArguments(args);
  const resolved: { space?: string } = {};
  try {
    await watchSession(args, resolved);
    // Only label a handled signal after observation and cleanup return with its shell status.
    if (process.exitCode === 130) recordTelemetryError("watch ended after SIGINT");
    if (process.exitCode === 143) recordTelemetryError("watch ended after SIGTERM");
  } catch (error) {
    if (!args.values.json) throw error;
    // A refusal says why in its own words, as the plain form does. A target that is not running or
    // will not admit this caller is refused as a ConnectRefusal, which carries the same classified
    // failure a CommandFailure does, so it is read through `failure()` rather than falling into the
    // generic sentence below under OPERATION_FAILED. Any other failure keeps that sentence, because
    // its message is not written for an operator.
    const refusal = isConnectRefusal(error) ? error : undefined;
    const remedy = refusal && spaceChoiceRemedy(refusal.cause, "watch", args, args.raw);
    const failure = isCommandFailure(error) ? error : refusal?.failure(remedy !== undefined ? () => remedy
      : refusal.parts?.restartRoot !== undefined ? crossFolderRemedy : hasMovedStackRemedy(refusal.cause) ? displayRemedy : undefined);
    if (failure) recordTelemetryFailure(failure.outcome, failure.code);
    const refusedSpace = refusal?.target?.space;
    const space = resolved.space ?? (typeof refusedSpace === "string" ? refusedSpace : undefined);
    for (const record of watchSetupFailureRecords(args, failure, space)) writeStreamRecord(record);
    process.exitCode = failure ? exitCode(failure.outcome, failure.code) : 5;
  }
}

async function watchSession(args: ParsedArgs, resolved: { space?: string }): Promise<void> {
  const values = args.values as FlagValues<typeof watchFlags>;
  const filter = (values.view === "feed" ? "activity" : values.view ?? "activity") as WatchFilter;
  const interactive = !values.json && !values.plain && !inputDisabledByFlag() && process.stdout.isTTY && process.stdin.isTTY;
  // connectOrThrow on BOTH paths. `connectOrExit` ends the process on one red line, so `watch` in a
  // stopped project answered with no mesh heading, no Next and exit 1, while `history`, `channel`
  // and `chat` in that same folder refused with the full block and exit 2 off the same refusal.
  // `watch` declares a structured output, so the kernel renders a thrown refusal under its own code.
  const connection = await connectOrThrow(values, "admin");
  resolved.space = connection.space;
  recordOperationSpace(connection.space);
  if (filter === "dms" && (connection.bearer || connection.creds)) throw new CommandFailure("refused", "UNSUPPORTED", "this observer is narrowed to channel traffic in authenticated spaces; no broader credential or private conversation was substituted");
  const user = connection.bearer ? values.json ? await userViewAuth(connection, "admin") : await userViewAuthOrExit(connection, "admin") : undefined;
  let opened = false;
  const ep = openObserver({
    space: connection.space, server: connection.server, tls: connection.tls, name: "watch", auth: user ? { user } : { creds: connection.creds },
    onConnection: () => { opened = true; },
  });
  const tapSubject = connection.creds || user ? chatWildcard(connection.space) : undefined;
  if (values.json || !interactive) {
    const { runWatchStream } = await import("../watch-json.js");
    return runWatchStream(ep, connection.space, tapSubject, filter, values.json ? "json" : "plain", () => opened);
  }
  const forced = process.env.FORCE_COLOR;
  if (!colorEnabled()) process.env.FORCE_COLOR = "0";
  const ui = await Promise.all([import("ink"), import("react"), import("../watch-view.js")]).finally(() => {
    if (forced === undefined) delete process.env.FORCE_COLOR;
    else process.env.FORCE_COLOR = forced;
  });
  const [{ render }, { createElement }, { WatchView }] = ui;
  const view = new MeshView(ep, { tapSubject, window: 300 });
  let entered = false;
  const restore = () => {
    if (!entered) return;
    entered = false;
    try { writeSync(process.stdout.fd, "\x1b[?1049l\x1b[?25h"); } catch { /* terminal closed */ }
  };
  let leave: (() => void) | undefined;
  // The handlers stay registered until the observer has stopped. With none of ours left, Ink's exit
  // hook raises the signal again and the process dies before that cleanup.
  const interrupt = () => { process.exitCode = 130; leave?.(); };
  const terminate = () => { process.exitCode = 143; leave?.(); };
  try {
    await view.start();
    writeSync(process.stdout.fd, "\x1b[?1049h");
    entered = true;
    process.once("exit", restore);
    process.on("SIGINT", interrupt);
    process.on("SIGTERM", terminate);
    const instance = render(createElement(WatchView, { view, initialFilter: filter, onLeave: () => leave?.() }), { exitOnCtrlC: false, maxFps: 30 });
    leave = () => instance.unmount();
    await instance.waitUntilExit();
  } finally {
    try { await view.stop(); }
    finally {
      process.off("exit", restore);
      process.off("SIGINT", interrupt);
      process.off("SIGTERM", terminate);
      restore();
    }
  }
}
