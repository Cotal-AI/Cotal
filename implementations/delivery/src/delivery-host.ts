/**
 * The multi-space delivery host (`cotal deliver --spaces <manifest> --server <url>`): one process
 * holding one delivery lane per space named in a manifest file, so a host runs one delivery process
 * instead of one per space.
 *
 * A lane is the daemon `cotal deliver --space` runs, held by this host instead of owning the
 * process ({@link openDeliveryLane}). Each lane reads its own space's credential from the one root,
 * dials the one broker on its own connections, and holds its own lease, watchdog, timer writer and
 * membership feed. Lanes share the process and nothing else, so one space losing its broker
 * connection, its credential or its lease closes that lane and leaves the others serving.
 *
 * The host is also the one process that may hold the broker's kick credential (`kick-authority.ts`):
 * when a space on the root retained the system-account signing seed, every lane kicks through the
 * host's kick authority and none opens a kick credential of its own.
 *
 * The manifest grammar and the reconcile lifecycle are `runSpaceHost` in `@cotal-ai/workspace`,
 * shared with the auth callout host. The manifest is version 1 (a list of space names: no lane serves
 * an endpoint) or version 2 (one object per space, `{"space": "<s>", "serve": ["artifacts"]}`), read by
 * the one shared parser. `serve` is that lane's `--serve`: an unknown name refuses that lane alone, at
 * its open, and a changed `serve` reopens that lane alone.
 */
import type { ParsedArgs } from "@cotal-ai/core";
import { parseSpaceManifest, runSpaceHost, type SpaceSettings, type SpaceSettingsManifest } from "@cotal-ai/workspace";
import { openDeliveryLane, type DeliveryLog } from "./delivery.js";
import { daemonRoot } from "./delivery-creds.js";
import { hostKickAuthority } from "./kick-authority.js";
import { retainedBrokerSeed } from "./sys-creds.js";

/** How long a signalled host waits for its lanes to release their leases before it exits anyway. A
 *  row left behind is the bucket TTL's to expire, as it is for a single-space daemon's 2s bound. */
const STOP_BOUND_MS = 10_000;

/** The flags of a single-space daemon. Each would be ignored or wrong for every other lane. `--serve`
 *  is per space, so it is the manifest's `serve` field instead. */
const SINGLE_SPACE_FLAGS = ["creds", "dev-mint", "shard", "shards", "serve"] as const;

/** One lane's settings: the endpoints it serves besides delivery. */
export interface DeliveryLaneSettings { serve: string[] }

/** A version 2 entry takes `serve`, a list of endpoint names. Only the shape is checked here: the names
 *  are checked when the lane opens, so an unknown one refuses that lane and not the whole manifest. */
export const deliveryLaneSettings: SpaceSettings<DeliveryLaneSettings> = {
  parse(_space, fields) {
    const extra = Object.keys(fields).filter((k) => k !== "serve");
    if (extra.length) throw new Error(`unknown field(s) ${extra.join(", ")}; an entry takes space and serve`);
    if (!("serve" in fields)) return { serve: [] };
    const serve = fields.serve;
    // The shape only: a list of non-empty strings. Each element is one name, taken as it is and checked
    // at the lane's open, so a name nobody serves refuses that lane and not the whole manifest.
    if (!Array.isArray(serve) || !serve.every((n) => typeof n === "string" && n !== ""))
      throw new Error(`serve must be a list of endpoint names, got ${JSON.stringify(serve)}`);
    return { serve: [...new Set(serve as string[])].sort() };
  },
  version1: { serve: [] },
};

/** Parse a delivery host manifest with the host's own rules, or throw naming what is wrong, with the
 *  message the host logs. A writer checks a manifest with it before renaming the file into place. */
export function parseDeliveryHostManifest(text: string): SpaceSettingsManifest<DeliveryLaneSettings> {
  return parseSpaceManifest(text, deliveryLaneSettings);
}

/** Refuse a `--spaces` run that is not one complete host invocation. Nothing is read or dialed yet. */
function validateDeliveryHost(args: ParsedArgs): { manifest: string; server: string } {
  const v = args.values as Record<string, string | undefined>;
  const manifest = v.spaces;
  if (manifest === undefined) throw new Error("deliver: --spaces <manifest> is required for the delivery host");
  if (args.positionals.length)
    throw new Error(`deliver --spaces runs the delivery host and takes no ${JSON.stringify(args.positionals[0])}; \`deliver pending\` reads one space with --space`);
  if (v.space !== undefined)
    throw new Error("deliver: --space and --spaces are alternatives - name one space or a manifest of spaces, not both");
  const single = SINGLE_SPACE_FLAGS.filter((flag) => v[flag] !== undefined);
  if (single.length)
    throw new Error(`deliver: ${single.map((f) => `--${f}`).join(" and ")} belong${single.length === 1 ? "s" : ""} to a single-space daemon and cannot be combined with --spaces; every lane reads its own space's credential from the root and runs one shard${single.includes("serve") ? ", and a lane serves the endpoints its manifest entry names in \"serve\" (version 2)" : ""}`);
  if (manifest.trim() === "") throw new Error("deliver: --spaces needs the path of a space manifest");
  const server = v.server;
  if (!server) throw new Error("deliver: --spaces requires --server <url>; every lane of one host dials that one broker");
  return { manifest, server };
}

/** Prefix a lane's ordinary lines with its space. */
function laneLog(space: string): DeliveryLog {
  return { out: (line, opts) => console.log(opts?.anonymous ? line : `[${space}] ${line}`), err: (line) => console.error(`[${space}] ${line}`) };
}

/** Run one multi-space delivery host until a signal ends it. At startup it serves every space it
 *  can, names each one it cannot, and retries those, so a fault in one space at a restart keeps no
 *  other space down. Each lane also answers its space's plane-claim liveness oracle, which an auth
 *  service restarting after a crash needs before it can reclaim its plane. */
export async function runDeliveryHost(args: ParsedArgs): Promise<void> {
  const { manifest, server } = validateDeliveryHost(args);
  const v = args.values as Record<string, string | undefined>;
  // One root for every lane, chosen once: `--root`, or the nearest `.cotal/` above the working directory.
  const root = daemonRoot(v);
  const tls = v.tls !== undefined;
  // The kick posture is decided once, here, and said out loud: with a retained seed on the root the
  // host is the kick authority for every lane; without one each lane is on its own stored evictor.
  const retained = await retainedBrokerSeed(root);
  const kickAuthority = retained === undefined ? undefined : hostKickAuthority({ root, server });
  if (retained !== undefined)
    console.error(`• delivery host: live eviction kicks through this process's one kick authority, minted per kick from the system-account signing seed retained by space "${retained.space}"; no lane opens a kick credential`);
  else
    console.error("! delivery host: no space on this root retained its system-account signing seed, so this process holds no kick authority; a lane kicks with its own connection evictor, and a lane without one refuses a live eviction");
  const host = await runSpaceHost({
    manifest,
    settings: deliveryLaneSettings,
    open: (space, lane) => openDeliveryLane({ space, server, root, rootNamed: v.root !== undefined, tls, serve: lane.serve, log: laneLog(space), ...(kickAuthority !== undefined ? { kickAuthority } : {}) }),
    startup: "servable",
    label: "delivery host",
    entry: "deliver --spaces",
    serving: "serving",
    onStop: (signal) => {
      console.error(`• delivery host: received ${signal}, closing every lane`);
      setTimeout(() => {
        console.error(`! delivery host: lanes still closing after ${STOP_BOUND_MS / 1000}s - exiting; a lease left behind expires with its bucket TTL`);
        process.exit(0);
      }, STOP_BOUND_MS).unref();
    },
  });
  // Every list in manifest order. The lanes open together, so the map holds them in the order
  // their opens settled.
  const serving = host.named.filter((space) => host.lanes.has(space));
  const opening = host.named.filter((space) => host.opening.has(space));
  const queued = host.named.filter((space) => host.queued.has(space));
  const waiting = host.named.filter((space) => !host.lanes.has(space) && !host.opening.has(space) && !host.queued.has(space));
  console.log(`✓ delivery host up (${serving.length} space(s)${serving.length ? `: ${serving.join(", ")}` : ""}${opening.length ? `; still opening ${opening.join(", ")}` : ""}${queued.length ? `; queued ${queued.join(", ")}` : ""}${waiting.length ? `; retrying ${waiting.join(", ")}` : ""}) - one delivery lane per space on ${server}${tls ? " with TLS required" : ""}`);
  process.exit(await host.ended);
}
