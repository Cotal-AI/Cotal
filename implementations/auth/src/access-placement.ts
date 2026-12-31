/**
 * Placement of the literal channel rows and their byte budget (SPEC 15.4). A pure function: it reads
 * no stored state and signs nothing. The caller passes the compiled rows, the previous credential's
 * read names and a measure for each bound the credential must fit.
 *
 * The order is every non-literal row, then the literal `deny` names, then the `post` names, then the
 * `read` names in three runs: those the previous credential compiled, the newly eligible names that
 * have a channel, and the names that have none. Each group is in lexical order and each name is
 * placed whole. A group stops at the first name that does not fit, because size never falls as names
 * are added, so the largest fitting prefix is found by halving.
 */
import { isConcreteChannel, type MintOpts } from "@cotal-ai/core";
import type { ChannelRows } from "./access-evaluator.js";

/** The channel lists one credential is minted from, as the plain `MintOpts` fields the agent profile reads. */
export type PlacedLists = Required<Pick<MintOpts,
  "allowSubscribe" | "literalSubscribe" | "denySubscribe" | "allowPublish" | "literalPublish" | "denyPublish" | "eventActors">>;

/** One bound the encoded credential must fit. `measure` returns the bytes of the credential built from the lists. */
export type PlacementCheck = {
  readonly label: string;
  readonly max: number;
  readonly measure: (lists: PlacedLists) => number | Promise<number>;
};

export type PlacementInput = {
  readonly rows: ChannelRows;
  /** The read names the principal's previous credential compiled, or none at the lifecycle's first mint. */
  readonly previousRead: readonly string[];
  /** The channels that exist. They order the read group and change no row. */
  readonly existingChannels: readonly string[];
  /** Read names whose compiled rows a write must not push out of the budget. A mint passes none. */
  readonly protectedRead: readonly string[];
  readonly checks: readonly PlacementCheck[];
  /** Called once, after every check has passed and before the result returns: the issuance record. It is never called on a refusal or a failed measure. */
  readonly record?: (accepted: PlacementAccepted) => void | Promise<void>;
};

export type PlacedNames = {
  /** A name denied for both read and post appears once for each, side by side. */
  readonly deny: readonly string[];
  readonly post: readonly string[];
  readonly read: readonly string[];
};

export type PlacementRefusal = "base-does-not-fit" | "forbid-does-not-fit" | "post-does-not-fit" | "pushes-out-protected-read";

export type PlacementAccepted = {
  readonly kind: "accept";
  readonly lists: PlacedLists;
  readonly placed: PlacedNames;
  /** The read names that got no rows, in placement order. */
  readonly notCompiled: readonly string[];
  /** The measured bytes of the accepted lists, one per check, in check order. */
  readonly bytes: readonly number[];
};

export type Placement =
  | PlacementAccepted
  | {
      readonly kind: "refuse";
      readonly reason: PlacementRefusal;
      /** The names whose rows did not fit, or the protected names pushed out. */
      readonly names: readonly string[];
    };

type DenyEntry = { readonly name: string; readonly kind: "read" | "post" };

type Plan = {
  readonly rows: ChannelRows;
  readonly denyPatterns: { readonly read: readonly string[]; readonly post: readonly string[] };
  readonly deny: readonly DenyEntry[];
  readonly post: readonly string[];
  readonly read: readonly string[];
};

type Counts = { readonly deny: number; readonly post: number; readonly read: number };

type Fit = { readonly count: number; readonly bytes: readonly number[] };

const sorted = (items: Iterable<string>): string[] => [...new Set(items)].sort();

const byName = (a: DenyEntry, b: DenyEntry): number =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : a.kind === b.kind ? 0 : a.kind === "read" ? -1 : 1;

function planOf(input: PlacementInput): Plan {
  const { rows, previousRead, existingChannels } = input;
  const patterns = (list: readonly string[]): string[] => list.filter(name => !isConcreteChannel(name));
  const names = (list: readonly string[]): string[] => sorted(list.filter(isConcreteChannel));
  const deny: DenyEntry[] = [
    ...names(rows.read.deny).map((name): DenyEntry => ({ name, kind: "read" })),
    ...names(rows.post.deny).map((name): DenyEntry => ({ name, kind: "post" })),
  ].sort(byName);
  const read = sorted([...rows.read.exact, ...rows.read.literals]);
  const kept = new Set(previousRead), exists = new Set(existingChannels);
  const fresh = read.filter(name => !kept.has(name));
  return {
    rows,
    denyPatterns: { read: patterns(rows.read.deny), post: patterns(rows.post.deny) },
    deny,
    post: sorted([...rows.post.exact, ...rows.post.literals]),
    read: [...read.filter(name => kept.has(name)), ...fresh.filter(name => exists.has(name)), ...fresh.filter(name => !exists.has(name))],
  };
}

function listsOf(plan: Plan, counts: Counts): PlacedLists {
  const { rows } = plan;
  const deny = plan.deny.slice(0, counts.deny), post = plan.post.slice(0, counts.post), read = plan.read.slice(0, counts.read);
  const exactRead = new Set(rows.read.exact), exactPost = new Set(rows.post.exact);
  const denied = (kind: DenyEntry["kind"]): string[] => deny.filter(entry => entry.kind === kind).map(entry => entry.name);
  return {
    allowSubscribe: read.filter(name => exactRead.has(name)),
    literalSubscribe: [...rows.read.patterns, ...read.filter(name => !exactRead.has(name))],
    denySubscribe: [...plan.denyPatterns.read, ...denied("read")],
    allowPublish: post.filter(name => exactPost.has(name)),
    literalPublish: [...rows.post.patterns, ...post.filter(name => !exactPost.has(name))],
    denyPublish: [...plan.denyPatterns.post, ...denied("post")],
    eventActors: [...rows.eventActors],
  };
}

/** The bytes of the credential for these lists under every check, or none when any check is over its bound. Every measure runs. */
async function measured(checks: readonly PlacementCheck[], lists: PlacedLists): Promise<number[] | undefined> {
  const bytes: number[] = [];
  for (const check of checks) bytes.push(await check.measure(lists));
  return bytes.every((size, i) => size <= (checks[i]?.max ?? -1)) ? bytes : undefined;
}

/** The largest count of `total` that fits, given that none fits as `floor`. */
async function largestFit(total: number, floor: readonly number[], fits: (count: number) => Promise<number[] | undefined>): Promise<Fit> {
  let low = 0, high = total, bytes = floor;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const found = await fits(mid);
    if (found === undefined) high = mid - 1;
    else {
      low = mid;
      bytes = found;
    }
  }
  return { count: low, bytes };
}

const refuse = (reason: PlacementRefusal, names: readonly string[]): Placement => ({ kind: "refuse", reason, names });

const patternRows = (plan: Plan): string[] => sorted([
  ...plan.rows.read.patterns, ...plan.rows.post.patterns, ...plan.denyPatterns.read, ...plan.denyPatterns.post,
]);

/**
 * Place the rows of one principal. A refusal carries no lists, so the caller stores nothing. An accept
 * names the read names that got no rows, and has called `record` once, after every check passed.
 */
export async function placeLiteralRows(input: PlacementInput): Promise<Placement> {
  const plan = planOf(input);
  const fits = (counts: Counts): Promise<number[] | undefined> => measured(input.checks, listsOf(plan, counts));
  const base = await fits({ deny: 0, post: 0, read: 0 });
  if (base === undefined) return refuse("base-does-not-fit", patternRows(plan));
  const deny = await largestFit(plan.deny.length, base, count => fits({ deny: count, post: 0, read: 0 }));
  if (deny.count < plan.deny.length) return refuse("forbid-does-not-fit", sorted(plan.deny.slice(deny.count).map(entry => entry.name)));
  const post = await largestFit(plan.post.length, deny.bytes, count => fits({ deny: deny.count, post: count, read: 0 }));
  if (post.count < plan.post.length) return refuse("post-does-not-fit", plan.post.slice(post.count));
  const counts = { deny: deny.count, post: post.count };
  const read = await largestFit(plan.read.length, post.bytes, count => fits({ ...counts, read: count }));
  const left = plan.read.slice(read.count);
  const compiled = new Set(input.previousRead), guarded = new Set(input.protectedRead);
  const pushed = left.filter(name => compiled.has(name) && guarded.has(name));
  if (pushed.length > 0) return refuse("pushes-out-protected-read", pushed);
  const accepted: PlacementAccepted = {
    kind: "accept",
    lists: listsOf(plan, { ...counts, read: read.count }),
    placed: { deny: plan.deny.map(entry => entry.name).slice(0, deny.count), post: plan.post.slice(0, post.count), read: plan.read.slice(0, read.count) },
    notCompiled: left,
    bytes: read.bytes,
  };
  await input.record?.(accepted);
  return accepted;
}
