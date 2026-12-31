/** `cotal_endpoints` with a query. It reads the caller's own listing page by page and keeps the rows that
 *  match. It asks for nothing else, so it finds and counts only what the listing shows this caller. */
import { REGISTRY_PAGE_LIMIT, type RegistryEndpointRow, type RegistryEndpointsInput, type RegistryEndpointsOutput } from "@cotal-ai/core";
import type { ToolResult } from "./tool-specs-shared.js";

/** One page of the listing, or what the tool answers instead of it. */
export type ListingPage = { page: RegistryEndpointsOutput } | { failed: ToolResult };

/** A search starts no further page after this long. */
const SEARCH_MS = 20_000;

/** Every word occurs in the endpoint's name, in the name of one of its commands or in what one of its instances says about itself. */
function matches(row: RegistryEndpointRow, words: readonly string[]): boolean {
  const texts = [row.endpoint, ...row.commands.map((command) => command.name), ...(row.unprojected ?? []),
    ...row.instances.flatMap((instance) => instance.description ?? [])].map((text) => text.toLowerCase());
  return words.every((word) => texts.some((text) => text.includes(word)));
}

/** Search the pages after `after`. `label` names whose view it is. A first page that fails is the answer.
 *  Later, a search that did not reach the last page says so and where to go on. */
export async function searchEndpoints(
  query: string, label: string, { after, limit = REGISTRY_PAGE_LIMIT }: { after?: string; limit?: number },
  read: (input: RegistryEndpointsInput) => Promise<ListingPage>, now: () => number = () => performance.now(),
): Promise<{ failed: ToolResult } | { header: string; page: RegistryEndpointsOutput }> {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const until = now() + SEARCH_MS;
  const rows: RegistryEndpointRow[] = [];
  let searched = 0;
  let source: RegistryEndpointsOutput["source"] | undefined;
  let next = after;
  let cut: string | undefined;
  do {
    const answer = await read(next === undefined ? {} : { after: next });
    if ("failed" in answer) {
      if (source === undefined) return answer;
      cut = "a page could not be read";
      break;
    }
    const { page } = answer;
    source = page.source;
    for (const [index, row] of page.rows.entries()) {
      searched++;
      if (matches(row, words) && rows.push(row) === limit && (page.next !== undefined || index < page.rows.length - 1)) {
        cut = `the search stops at ${limit} ${limit === 1 ? "match" : "matches"}`;
        next = row.endpoint;
        break;
      }
    }
    if (cut !== undefined) break;
    next = page.next;
    if (next !== undefined && now() >= until) cut = `the search stops after ${SEARCH_MS / 1000} seconds`;
  } while (next !== undefined && cut === undefined);
  const shown = JSON.stringify(query);
  const scope = `${label} can call${after === undefined ? "" : ` after "${after}"`}`;
  const header = cut === undefined
    ? rows.length
      ? `${rows.length} of the ${searched} endpoints ${scope} match ${shown} (source: ${source}). All ${searched} were searched.`
      : `None of the ${searched} endpoints ${scope} matches ${shown} (source: ${source}). All ${searched} were searched. A search looks at the names of endpoints and commands and at the descriptions listed with them, and every word has to occur.`
    : `${rows.length || "No"} match${rows.length === 1 ? "" : "es"} for ${shown} in the first ${searched} endpoints ${scope} (source: ${source}). Not all were searched: ${cut}. Pass the same query with after="${next}" to go on.`;
  return { header, page: { rows, ...(cut !== undefined && next !== undefined ? { next } : {}), source: source! } };
}
