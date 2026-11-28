import { readFileSync } from "node:fs";
import { join } from "node:path";
import { hostPackageDir } from "./extensions.js";

/** Semver precedence, or `undefined` when either side does not parse. Deliberately NOT the seed
 *  store's comparator: that one throws (with a `cotal ext seed` remedy in the message) so a corrupt
 *  stamp can't be silently mis-ordered, and it lives above this tier where this package can't reach
 *  it. Here an unrankable version must yield "cannot rank", never an exception and never a guess. */
export function comparePeerVersions(a: string, b: string): number | undefined {
  const pa = parse(a);
  const pb = parse(b);
  if (!pa || !pb) return undefined;
  for (let i = 0; i < 3; i++) if (pa.rel[i] !== pb.rel[i]) return pa.rel[i] > pb.rel[i] ? 1 : -1;
  // A release outranks a prerelease of the same core version; otherwise compare prerelease fields.
  if (!pa.pre.length !== !pb.pre.length) return pa.pre.length ? -1 : 1;
  for (let i = 0; i < Math.max(pa.pre.length, pb.pre.length); i++) {
    const x = pa.pre[i];
    const y = pb.pre[i];
    if (x === undefined) return -1; // fewer prerelease fields ⇒ lower precedence
    if (y === undefined) return 1;
    if (x === y) continue;
    const xNumber = /^\d+$/.test(x), yNumber = /^\d+$/.test(y);
    if (xNumber !== yNumber) return xNumber ? -1 : 1;
    return xNumber ? (x.length === y.length ? (x > y ? 1 : -1) : x.length > y.length ? 1 : -1) : x > y ? 1 : -1;
  }
  return 0;
}

function parse(v: string): { rel: [number, number, number]; pre: string[] } | undefined {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([\da-z-]+(?:\.[\da-z-]+)*))?(?:\+[\da-z-]+(?:\.[\da-z-]+)*)?$/i.exec(v);
  if (!match) return undefined;
  const rel = [Number(match[1]), Number(match[2]), Number(match[3])] as [number, number, number];
  const pre = match[4]?.split(".") ?? [];
  if (rel.some((item) => !Number.isSafeInteger(item)) || pre.some((item) => /^0\d+$/.test(item))) return undefined;
  return { rel, pre };
}

/** The lowest version a declared peer range admits, when the range states one. `*`, `x`, and every
 *  shape this does not recognize yield `undefined` — an unread range must not be read as `0.0.0`,
 *  which would silently rank every core as satisfying it. */
export function declaredFloor(range: string): string | undefined {
  const m = /^\s*(?:>=|\^|~|=)?\s*(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\s*$/.exec(range);
  return m ? m[1] : undefined;
}

interface PeerSkewBase {
  /** The peer package the extension resolved against. */
  readonly peer: string;
  readonly peerVersion: string;
  readonly peerPath: string;
  /** Why the ranking came out this way, in the operator's terms. */
  readonly because: string;
}

export type PeerSkew =
  | (PeerSkewBase & {
      readonly side: "peer-behind";
      /** The version the peer must reach for this pair to match. */
      readonly needsAtLeast: string;
    })
  | (PeerSkewBase & { readonly side: "same-version" | "extension-behind" | "unrankable" });

/** Recommend upgrading an installed peer or rebuilding its source checkout. */
export function upgradeRemedy(peerPath: string, needsAtLeast: string): string {
  const installed = /(^|[/\\])node_modules[/\\]/.test(peerPath);
  return installed
    ? `upgrade the cotal that owns it: \`npm i -g cotal-ai@${needsAtLeast}\``
    : `that path is a source checkout rather than an installed copy, so rebuild it at ${needsAtLeast} or newer`;
}

/** Locate the peer this process would have linked, and rank it against the extension. */
export function diagnosePeerSkew(pkg: string, extVersion: string, peer: string, declared: string | undefined): PeerSkew | undefined {
  let peerPath: string;
  let peerVersion: string;
  try {
    peerPath = hostPackageDir(peer);
    const v = (JSON.parse(readFileSync(join(peerPath, "package.json"), "utf8")) as { version?: string }).version;
    if (typeof v !== "string") return undefined;
    peerVersion = v;
  } catch {
    return undefined;
  }
  const base = { peer, peerVersion, peerPath } as const;

  // A declared floor above the installed peer gives a minimum version for the remedy.
  const floor = declared === undefined ? undefined : declaredFloor(declared);
  if (floor !== undefined && (comparePeerVersions(peerVersion, floor) ?? 0) < 0) {
    return {
      ...base,
      side: "peer-behind",
      needsAtLeast: floor,
      because: `it declares ${peer} ${declared}, and the linked ${peer} is older than that`,
    };
  }

  // Without a declared floor, only first-party versions can be compared because they move together.
  if (!pkg.startsWith("@cotal-ai/")) {
    return { ...base, side: "unrankable", because: `${pkg} is not a @cotal-ai/* package, so its version does not rank against ${peer}'s` };
  }
  const order = comparePeerVersions(extVersion, peerVersion);
  if (order === undefined) return { ...base, side: "unrankable", because: `${extVersion} and ${peerVersion} do not both parse as semver` };
  if (order > 0) {
    return {
      ...base,
      side: "peer-behind",
      needsAtLeast: extVersion,
      because: `@cotal-ai/* versions move in lockstep, and ${extVersion} is newer than the linked ${peer} ${peerVersion}`,
    };
  }
  if (order === 0) return { ...base, side: "same-version", because: `both are ${peerVersion}` };
  return { ...base, side: "extension-behind", because: `@cotal-ai/* versions move in lockstep, and ${extVersion} is older than the linked ${peer} ${peerVersion}` };
}
