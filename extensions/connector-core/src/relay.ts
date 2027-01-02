/**
 * Cotal lifecycle hook relay — stateless.
 *
 * The agent runtime runs a hook on a lifecycle event and pipes the event JSON (which
 * includes `hook_event_name`) on stdin. We forward it to this session's connector over
 * its local control socket and print the reply for the runtime to apply, but only once the
 * connector has proved it holds the endpoint's key and the reply's MAC verifies (the control
 * exchange in `@cotal-ai/core/control-exchange`). The key itself is never sent. It must NEVER
 * block the session: any error → exit 0, no output. An event the hook marks as held waits for its
 * reply with no deadline once a proven server has it, while the runtime's own dialog stays open.
 * The Claude Code hook entry points are one-liners over {@link runHookRelay}.
 */
import { connect } from "node:net";
import { checkControlSocketDir, clientExchange, type ControlEndpoint } from "@cotal-ai/core/control-exchange";
import { SUN_PATH_MAX_BYTES } from "./runtime.js";
import { controlFromEnv, hasIdentity } from "./session-env.js";

/** Re-exported for a plugin process that must stay off the barrel, as a hook does. */
export { hasIdentity, SUN_PATH_MAX_BYTES };

const TIMEOUT_MS = 2000;
/** The most reply JSON a hook takes, in bytes. A reply is the hook's output for its runtime, and the
 *  largest today is the Claude Code hook's, whose injected context is capped at 9,000 characters:
 *  under 64 KiB as JSON even if every character were escaped. 1 MiB, the request cap, leaves room for
 *  that to grow and still bounds what a proven but runaway server can make a hook hold. */
const MAX_HOOK_REPLY_BYTES = 1 << 20;
const MAY_HAVE_BEEN_HANDLED =
  "this session's control endpoint proved it holds the session's key and was sent the event, " +
  "but no proven reply came back, so the event may have been handled. No reply was used.";
/** A startup hook may run before the MCP process has bound its socket. Do not turn one early
 * ENOENT into a permanently lost lifecycle event. */
const CONNECT_RETRY_INITIAL_MS = 25;
const CONNECT_RETRY_MAX_MS = 250;
/**
 * How long a SessionStart fired at launch keeps dialing a connector that has not bound its socket.
 * Claude Code fires that hook before the session's MCP servers are available and starts the
 * connector process alongside it. Measured with six managed seats starting at once, the connector
 * bound up to four seconds after the hook began, and a relay that stopped at two seconds lost the
 * only event carrying `source`, so the seat published no events for the whole session. Claude Code
 * gives its MCP servers 30 seconds to connect; a connector not bound by then has been dropped.
 * Once connected, the exchange still has {@link TIMEOUT_MS}.
 */
const LAUNCH_CONNECT_MS = 30_000;
/** The SessionStart sources that fire as the session's process launches. A clear or a compaction
 *  fires with the connector already bound, so it keeps the short budget. */
const LAUNCH_SOURCES: ReadonlySet<unknown> = new Set(["startup", "resume", "fork"]);

const isRetryableConnectError = (error: unknown): boolean => {
  const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
  // These all mean no connection was established and can describe a listener that is still coming
  // up or being replaced. Permission/path-shape/resource faults are permanent and fail open now.
  return ["ENOENT", "ECONNREFUSED", "ECONNRESET", "EPIPE", "EAGAIN", "EBUSY"].includes(code ?? "");
};

const isSessionStart = (event: unknown): boolean =>
  event !== null &&
  typeof event === "object" &&
  (event as { hook_event_name?: unknown }).hook_event_name === "SessionStart";

/**
 * One bounded warning per hook process, on stderr, with no values in it.
 *
 * FAIL OPEN IS NOT THE SAME AS FAIL SILENT, and this relay was doing both. A hook that throws is a
 * hook that blocked a human's session, so the catch below stays. But a material file that is
 * missing, permissive, malformed, or contradicted by a direct carrier used to produce a hook that
 * did nothing and said nothing: the seat runs, presence never advances, no queued peer message is
 * ever injected, and there is no line anywhere to read. That is the same failure this connector's
 * Python counterpart shipped, one connector over, and it is why the repair is a WARNING rather than
 * a stricter refusal.
 *
 * Bounded means once per process, and the runtime starts one hook process per lifecycle event, so a
 * genuinely broken session keeps saying so. That is the intended trade: the alternative is a single
 * line early in a session that scrolls away, for a fault that persists until someone fixes the
 * launch. Nothing is interpolated into the message. The variable NAMES are the diagnosis and the
 * operator can read their own environment; a value in a hook's stderr is a disclosure in whatever
 * captures that stream.
 */
let warned = false;
function warnOnce(message: string): void {
  if (warned) return;
  warned = true;
  try {
    process.stderr.write(`[cotal-connector] ${message}\n`);
  } catch {
    /* a hook that cannot even warn still must not block the session */
  }
}

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve("");
    let d = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => (d += c));
    process.stdin.on("end", () => resolve(d));
    process.stdin.on("error", () => resolve(d));
  });
}

/**
 * Print the reply for the runtime and leave.
 *
 * `confirm` is the connector's delivery receipt. stdout to a pipe is async, so exit()ing right
 * after write() can truncate a large reply — we exit from the write callback, and a 1s backstop
 * guarantees we still leave if it never flushes. That backstop is the dangerous path: the connector
 * has already handed us peer messages, and if we die here they are gone from the runtime's point of
 * view. So the receipt is sent from the flush callback ONLY. A backstop exit sends nothing, the
 * connector scores the reply undelivered, and the batch stays un-acked for redelivery.
 */
function done(out: string, confirm?: (then: () => void) => void): void {
  const exit = (): void => process.exit(0);
  const t = out.trim();
  if (!t) return exit(); // fail open — never blocks the session
  // A failing stdout ALSO emits "error"; unhandled on a stream that throws, which would turn a
  // vanished runtime into a non-zero hook exit. The callback below is what decides the receipt; this
  // only keeps the promise that a hook never blocks the session.
  process.stdout.on("error", () => exit());
  // The callback fires on FAILURE too (EPIPE, ERR_STREAM_DESTROYED — a runtime that closed the pipe).
  // Confirming there would be the exact lie this receipt exists to prevent: a commit with zero bytes
  // delivered. Only a clean write earns the receipt; anything else exits silent and the batch
  // redelivers.
  process.stdout.write(t + "\n", (err?: Error | null) => {
    if (err || !confirm) return exit();
    confirm(exit);
  });
  setTimeout(exit, 1000);
}

/** Answers one hook event inside the hook process, before the control socket is resolved. A reply
 *  is printed as the hook's output and the event is not relayed; `undefined` relays it as usual.
 *  It runs in every session. `managed` says whether the session carries a mesh identity, which is
 *  the only kind the relay forwards. */
export type LocalHookAnswer = (event: unknown, session: { managed: boolean }) => Record<string, unknown> | undefined;

/**
 * How one event of a session the launcher did not start is relayed. Such a session carries no
 * launch material, so without this nothing of it is relayed at all. A host that serves one of its
 * conversations writes an endpoint for that exact session; this names it and turns the proven reply
 * into the hook's output, which is how a reply in a shape of the host's own never reaches the
 * runtime unread.
 */
export interface PersonalRelay {
  /** The endpoint this event is held on. Dialed and proved exactly as a launched session's is. */
  readonly endpoint: ControlEndpoint;
  /** Fields the request carries beside the event. */
  readonly request?: Record<string, unknown>;
  /** The hook's output for one proven reply, or `""` to answer nothing. A reply that answers
   *  nothing sends no receipt, so the server scores it undelivered. */
  output(reply: string): string;
}

export interface HookRelayOptions {
  /** Events the connector holds until someone answers them, such as a tool permission. The 2 s
   *  deadline still bounds the dial and the server's proof of a held event, and ends once its request
   *  was sent to a proven server, so only the runtime's own hook timeout bounds the wait for the reply. */
  readonly holds?: (event: unknown) => boolean;
  /** Add host-local hook output without changing the connector's reply or delivery receipt. */
  readonly decorate?: (event: unknown, reply: string) => string;
  /** Relay this event of an unmanaged session over the endpoint a host wrote for its session. */
  readonly personal?: (event: unknown) => PersonalRelay | undefined;
}

/** Relay one hook event from stdin to the connector's control socket and print the reply. `answer`
 *  runs first, so a decision that needs no connector state holds even when the socket is down. */
export async function runHookRelay(
  answer?: LocalHookAnswer,
  observe?: (event: unknown, session: { managed: boolean }) => Promise<void>,
  opts: HookRelayOptions = {},
): Promise<void> {
  const managed = hasIdentity();
  if (!managed && !answer && !observe && !opts.personal) return done(""); // plain session with nothing to answer — no-op
  const raw = (await readStdin()).trim() || "{}";
  let event: unknown = {};
  try {
    event = JSON.parse(raw); // the hook event the runtime piped in
  } catch {
    /* malformed — relay an empty event under a valid token */
  }
  const output = (reply: string): string => {
    try { return opts.decorate?.(event, reply) ?? reply; }
    catch { return reply; }
  };
  let local: Record<string, unknown> | undefined;
  try {
    local = answer?.(event, { managed });
  } catch {
    /* an answer that throws must not block the session; relay the event instead */
  }
  if (local) return done(output(JSON.stringify(local)));
  try { await observe?.(event, { managed }); } catch { /* observation cannot block a native hook */ }
  // The socket path comes from the launch env; the key and version come from the launch-material
  // file that env points at (the same file the in-agent server reads), never recomputed from public
  // identity. A malformed or missing material file, or a version this build does not speak, THROWS
  // from controlFromEnv, and a hook that throws is a hook that blocked the session, so it is caught
  // here and treated as "no control session": fail open is this relay's whole contract.
  let control: ControlEndpoint | undefined;
  let personal: PersonalRelay | undefined;
  if (managed) {
    try {
      control = controlFromEnv();
    } catch {
      warnOnce(
        "this session's control endpoint could not be resolved: the launch material is missing, " +
          "unreadable, readable beyond its owner, malformed, from another release, or contradicted by direct COTAL_ variables. " +
          "Lifecycle relays are disabled for this session, so presence will not advance and queued peer " +
          "messages will not be injected. Check COTAL_LAUNCH_MATERIAL and COTAL_CONTROL_SOCKET.",
      );
      return done(output(""));
    }
  } else {
    // A session the launcher did not start has no launch material and never reads one. It is
    // relayed only over an endpoint a host wrote for this exact session, and only for the events
    // that host serves; anything else leaves the session alone, as before.
    try {
      personal = opts.personal?.(event);
    } catch {
      /* a lookup that throws relays nothing */
    }
    if (!personal) return done(output(""));
    control = personal.endpoint;
  }
  // No control endpoint AT ALL is not warned about: the MCP server refuses that session at startup
  // and names the missing pair, and warning here would repeat it on every hook and teach the
  // operator to ignore the channel.
  if (!control) return done(output(""));
  const endpoint = control;
  const relay = personal;
  dialAndRelay(endpoint, event, relay, opts.holds, output);
}

/** Dial the resolved control socket, run the proven exchange, and finish by printing the reply (with
 *  its receipt when the exchange confirms one). Retries only a SessionStart the connector may not
 *  have bound its socket for yet; any other hook fails open as soon as the connect fails. */
function dialAndRelay(
  endpoint: ControlEndpoint,
  event: unknown,
  relay: PersonalRelay | undefined,
  holds: ((event: unknown) => boolean) | undefined,
  output: (reply: string) => string,
): void {
  const answered = (reply: string): string => {
    if (!relay) return reply;
    try { return relay.output(reply); }
    catch { return ""; } // a reply the hook cannot read is no answer, never a decision it guessed
  };
  let held = false;
  try {
    held = holds?.(event) === true;
  } catch {
    /* a predicate that throws holds nothing */
  }
  const startupCritical = isSessionStart(event);
  const launch = startupCritical && LAUNCH_SOURCES.has((event as { source?: unknown }).source);
  let sock: ReturnType<typeof connect> | undefined;
  let settled = false;
  let retryDelayMs = CONNECT_RETRY_INITIAL_MS;
  const drop = (candidate = sock): void => {
    try {
      candidate?.destroy();
    } catch {
      /* ignore */
    }
  };
  const settle = (): boolean => {
    if (settled) return false;
    settled = true;
    clearTimeout(timer);
    return true;
  };
  const finish = (out: string): void => {
    if (!settle()) return;
    drop();
    done(output(out));
  };
  /** Got a proven reply: keep the socket until stdout has flushed, then send its receipt (a MAC over
   *  this connection's nonces and the reply) down it. Anything that kills us first (the 1s backstop,
   *  the runtime SIGKILLing the hook) closes the socket with no receipt, which is exactly the signal
   *  the connector needs to NOT commit the batch. */
  const finishWithReceipt = (out: string, receipt: string, candidate: ReturnType<typeof connect>): void => {
    if (!settle()) return;
    done(output(out), (then) => {
      try {
        candidate.write(receipt, () => {
          drop(candidate);
          then();
        });
      } catch {
        then(); // connector already gone; it scores this undelivered and redelivers
      }
    });
  };
  // Set once the event has been written to a proven server. Past that point every way of ending
  // without a proven reply (the deadline, a socket error, the exchange refusing) says the event may
  // have been handled, and nothing is retried.
  let requestSent = false;
  const unanswered = (): void => {
    if (settled) return;
    if (requestSent) warnOnce(MAY_HAVE_BEEN_HANDLED);
    finish("");
  };
  let timer = setTimeout(unanswered, launch ? LAUNCH_CONNECT_MS : TIMEOUT_MS);

  const retryLater = (): void => {
    const wait = retryDelayMs;
    retryDelayMs = Math.min(retryDelayMs * 2, CONNECT_RETRY_MAX_MS);
    setTimeout(dial, wait);
  };
  const dial = (): void => {
    if (settled) return;
    // Off Windows the socket must sit in a directory only this user can enter, checked right before
    // each dial. A directory that is missing reads like a connector that is not up yet; one that
    // exists and is not private counts as no endpoint, so nothing is sent and nothing is printed.
    const dir = checkControlSocketDir(endpoint.path);
    if (!dir.ok) {
      if (dir.absent && startupCritical) return retryLater();
      if (!dir.absent)
        warnOnce(
          "this session's control socket is not in a directory private to this user, so the hook " +
            "connected to nothing. Lifecycle relays are disabled until the connector is relaunched.",
        );
      return finish("");
    }
    const candidate = connect(endpoint.path);
    sock = candidate;
    let connected = false;
    // `handoff` opts into the confirmed-delivery protocol: the connector holds the connection open
    // and treats our receipt, not its own socket write, as proof the reply reached the runtime.
    candidate.on("connect", () => {
      if (settled || sock !== candidate) return;
      connected = true;
      if (launch) {
        clearTimeout(timer);
        timer = setTimeout(unanswered, TIMEOUT_MS);
      }
      try {
        clientExchange(
          candidate,
          endpoint,
          { ...relay?.request, event, handoff: true },
          (result) => {
            if (settled || sock !== candidate) return;
            // A personal reply the hook does not take prints nothing, and `done` sends the receipt
            // only after printed output, so that reply is never confirmed to its server.
            if (result.ok) return finishWithReceipt(answered(result.reply), result.receipt, candidate);
            // Once the request has been written the server may have handled it, so say so rather
            // than claim nothing happened. Either way nothing is retried and no reply is used.
            if (result.requestSent) return unanswered();
            // A stand-in on a dead server's name, or a connector from another release, both end here.
            warnOnce(
              "this session's control endpoint did not prove it holds the session's key, so nothing was " +
                "relayed and no reply was used. A connector from another release looks the same as a stand-in.",
            );
            finish("");
          },
          {
            maxReplyBytes: MAX_HOOK_REPLY_BYTES,
            onRequestSent: () => {
              requestSent = true;
              // A proven server has the held event: it answers when someone does, or closes.
              if (held) clearTimeout(timer);
            },
          },
        );
      } catch {
        finish("");
      }
    });
    candidate.on("error", (error) => {
      if (settled || sock !== candidate) return;
      if (!connected && startupCritical && isRetryableConnectError(error)) {
        drop(candidate);
        retryLater();
        return;
      }
      // Only SessionStart may outpace creation of the connector process. Later hooks must preserve
      // immediate fail-open, and once the frame may have reached a connector any retry could deliver
      // one lifecycle event twice.
      unanswered();
    });
  };

  dial();
}
