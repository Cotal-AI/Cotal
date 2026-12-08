import { oneLine, type CotalEndpoint, type PresenceEvent } from "@cotal-ai/core";
import { consoleLabel } from "./console/label.js";
import { brokerAddressForDisplay, localeIsUtf8, plainPunctuation, type ConnectRefusal, type Connection } from "@cotal-ai/workspace";
import { credentialEnded } from "./lib/connect.js";
import { MeshView, type FeedEntry } from "@cotal-ai/workspace/view";
import { activityDetail, c, color256, presenceDetail, statusBadge } from "./ui.js";

// ---- per-agent color (ANSI) ------------------------------------------------

// Readable 256-color palette; avoids the status hues (green/yellow/red) so an agent's name
// never reads as a status. (The Ink TUI keeps a parallel hex palette in console/ui/theme.ts —
// color is a per-surface presentation concern, not part of the shared model.)
const PALETTE = [39, 208, 170, 78, 214, 111, 203, 150, 141, 180, 117, 222, 75, 209];
const colorCache = new Map<string, (s: string) => string>();

export function agentColor(name: string): (s: string) => string {
  let fn = colorCache.get(name);
  if (!fn) {
    let h = 0;
    for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    fn = color256(PALETTE[h % PALETTE.length]);
    colorCache.set(name, fn);
  }
  return fn;
}

const who = (ref: { name: string; id?: string; role?: string }) => {
  const label = consoleLabel(ref);
  return agentColor(label)(label);
};

const ts = (epochMs: number) => c.dim(new Date(epochMs).toLocaleTimeString());

// ---- formatting a feed entry / presence change into a line -----------------

// A peer writes the body, its names and the destination it claims. Each is escaped before it is
// colored, so it cannot carry a control sequence to the terminal, as watch --plain and history do.
function target(e: FeedEntry, ascii: boolean): string {
  if (e.delivery === "multicast") return c.cyan("#" + oneLine(e.channel ?? "?"));
  if (e.delivery === "anycast") return c.dim("@" + oneLine(e.toService ?? "?"));
  const names = (e.toNames ?? []).map((n) => agentColor(n)(oneLine(n))).join(", ");
  const mult = e.count && e.count > 1 ? c.dim(` (${e.count}${ascii ? "x" : "×"})`) : "";
  return names + mult;
}

function feedLine(e: FeedEntry, ascii: boolean): string {
  return `${ts(e.ts)} ${who(e.from)} ${c.dim("→")} ${target(e, ascii)}: ${oneLine(e.text)}`;
}

function presenceLine(ev: PresenceEvent, ascii: boolean): string {
  if (ev.presence.status === "asleep")
    return `${ts(Date.now())} ${c.dim("status ")} ${who(ev.presence.card)} is asleep (${statusBadge(ev.presence.status, !ascii)})`;
  const label =
    ev.type === "join"
      ? c.green("join   ")
      : ev.type === "offline"
        ? c.dim("offline")
        : c.dim("update ");
  return `${ts(Date.now())} ${label} ${who(ev.presence.card)} ${statusBadge(ev.presence.status, !ascii)}${presenceDetail(ev.presence)}${activityDetail(ev.presence)}`;
}

// ---- the passive line stream (console --plain / pipes) ---------------------

/** Wire the (not-yet-started) observer into a scrolling line log via the shared MeshView, and
 *  park until SIGINT. MeshView owns the endpoint lifecycle and all the normalization; this just
 *  prints presence changes and each classified+coalesced feed entry as it lands. `plain`, and a
 *  locale whose character set is not UTF-8, write the lines as plain does: no status marks, and the
 *  punctuation in ASCII wherever it appears. While the connection is down one line says so; when it
 *  drops and the credential of `conn` can no longer connect, the log ends by throwing that
 *  credential's refusal. */
export async function runLog(ep: CotalEndpoint, space: string, tapSubject?: string, plain = false, conn?: Connection): Promise<void> {
  const ascii = plain || !localeIsUtf8();
  const print = (line: string): void => console.log(ascii ? plainPunctuation(line) : line);
  const view = new MeshView(ep, tapSubject ? { tapSubject } : {});
  let refused!: (refusal: ConnectRefusal) => void;
  let failed!: (error: unknown) => void;
  const ending = new Promise<ConnectRefusal>((resolve, reject) => { refused = resolve; failed = reject; });
  let checking: Promise<boolean> | undefined;
  let stopping = false;
  /** Whether the credential has ended the log; one check runs at a time. */
  const check = (): Promise<boolean> => checking ??= (conn === undefined ? Promise.resolve(false) : credentialEnded(conn).then(
    (refusal) => { if (!stopping && refusal) refused(refusal); return refusal !== undefined; },
    (error: unknown) => { if (!stopping) failed(error); return true; },
  )).finally(() => { checking = undefined; });
  // A failure is shown once the check finds the credential still usable, and not while the
  // connection is down, which one line reports instead.
  let outage = false;
  const report = (line: string) => {
    if (!stopping) void check().then((ended) => { if (!stopping && !ended && !outage) console.error(line); });
  };
  ep.on("error", (e: Error) => report(c.red("! " + oneLine(e.message))));
  // The socket edge drops at once, while the client still reconnects on its own, and the
  // connection only once that gives up; either one starts the outage, and either one coming back ends it.
  const edge = ({ connected }: { connected: boolean }) => {
    if (stopping) return;
    if (connected) {
      if (outage) console.error(c.dim("the connection was re-established; messages sent while it was down are not shown"));
      outage = false;
      return;
    }
    if (outage) return void check();
    outage = true;
    void check().then((ended) => { if (!stopping && !ended && outage) console.error(c.yellow(`! the connection to ${(conn && brokerAddressForDisplay(conn.server)) ?? "the broker"} was lost; re-establishing it`)); });
  };
  ep.on("transport", edge);
  ep.on("connection", edge);
  view.on("warning", (e: Error) => report(c.yellow("! " + oneLine(e.message))));
  view.on("presence", (ev) => print(presenceLine(ev as PresenceEvent, ascii)));
  view.on("entry", (e) => print(feedLine(e as FeedEntry, ascii)));
  await view.start();
  console.log(c.dim(`watching space ${c.bold(space)} - Ctrl-C to stop\n`));
  const shutdown = async (code: number) => {
    if (stopping) return;
    stopping = true;
    await view.stop();
    process.exit(code);
  };
  process.on("SIGINT", () => void shutdown(130));
  process.on("SIGTERM", () => void shutdown(143));
  const refusal = await ending;
  await view.stop();
  throw refusal.failure();
}
