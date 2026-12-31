import { isDerivedOwner, parsePrincipalKey, PLATFORM_OWNER_PREFIX, principalFromConnz } from "./subjects.js";

export const CONNECTION_BUCKET_MAX = Object.freeze([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 20, 50, 100, 200, Infinity] as const);

export interface ConnectionDistribution {
  /** Number of people in each bucket, in CONNECTION_BUCKET_MAX order. */
  people: readonly number[];
  platform: number;
  unattributable: number;
}

export interface ConnzConnection {
  cid?: number;
  authorized_user?: string;
  subscriptions_list?: string[];
  name?: string;
  tags?: string[];
}

export interface ConnzReply {
  server?: { id?: string; cluster?: string };
  data?: { server_id?: string; total?: number; offset?: number; limit?: number; connections?: ConnzConnection[] };
  error?: unknown;
}

/** Count only pages from a proven standalone server with one stable total. */
export class MembershipConnectionCount {
  #serverId: string | undefined;
  #total: number | undefined;
  #invalid = false;
  // The server is pinned above, so each cid here represents a distinct (serverId, cid) pair.
  #cids = new Set<number>();
  #owners = new Map<string, number>();
  #platform = 0;
  #unattributable = 0;

  page(reply: ConnzReply, offset: number, limit: number): void {
    const sid = reply?.server?.id;
    const data = reply?.data;
    const total = data?.total;
    if (reply?.error !== undefined || typeof sid !== "string" || sid.length === 0 || reply.server?.cluster !== undefined ||
      (this.#serverId !== undefined && sid !== this.#serverId) ||
      (data?.server_id !== undefined && data.server_id !== sid) || (data?.offset !== undefined && data.offset !== offset) ||
      typeof total !== "number" || !Number.isSafeInteger(total) || total < 0 ||
      (this.#total !== undefined && total !== this.#total) || !Array.isArray(data?.connections) ||
      data.connections.length !== Math.min(limit, Math.max(0, total - offset))) {
      this.#invalid = true;
      return;
    }
    this.#serverId = sid;
    this.#total = total;
  }

  row(row: ConnzConnection): void {
    if (this.#invalid) return;
    const cid = row?.cid;
    if (typeof cid !== "number" || !Number.isSafeInteger(cid) || cid <= 0 ||
      (row.tags !== undefined && (!Array.isArray(row.tags) || row.tags.some((tag) => typeof tag !== "string"))) ||
      (row.authorized_user !== undefined && typeof row.authorized_user !== "string")) {
      this.#invalid = true;
      return;
    }
    if (this.#cids.has(cid)) return;
    this.#cids.add(cid);
    const principal = principalFromConnz(row, { allowPlatform: true });
    const owner = principal === null ? "" : parsePrincipalKey(principal)!.owner;
    if (isDerivedOwner(owner)) this.#owners.set(owner, (this.#owners.get(owner) ?? 0) + 1);
    else if (owner.startsWith(PLATFORM_OWNER_PREFIX)) this.#platform++;
    else this.#unattributable++;
  }

  distribution(): ConnectionDistribution | undefined {
    if (this.#invalid || this.#total === undefined || this.#cids.size !== this.#total) return undefined;
    const people = CONNECTION_BUCKET_MAX.map(() => 0);
    for (const count of this.#owners.values()) people[CONNECTION_BUCKET_MAX.findIndex((max) => count <= max)]++;
    return { people, platform: this.#platform, unattributable: this.#unattributable };
  }
}
