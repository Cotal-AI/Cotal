/**
 * The newest released desktop version, read straight from the release feed (#11267). Linux has no
 * built-in updater, so the window asks for this instead of the background service's update check, and
 * it works with the service stopped or not set up. It reads the same `desktop-latest.json` the macOS and
 * Windows updater reads and uses only its `version`. Nothing is downloaded or installed.
 */
export const DESKTOP_FEED = "https://github.com/Cotal-AI/Cotal/releases/latest/download/desktop-latest.json";

/** What the window shows: the version, or one plain sentence saying why there is none. */
export type LatestRelease = { readonly version: string; readonly checkedAt: number } | { readonly failure: string; readonly checkedAt: number };

export const FEED_FAILURE = {
  unreachable: "Cotal could not reach the release feed. Check this computer's internet connection, then check again.",
  answered: "The release feed answered with an error. Check again later.",
  unreadable: "Cotal could not read the release feed. Check again later.",
} as const;

const MAX_FEED_BYTES = 256 * 1024;

/** The feed's version, or undefined when the body is not a feed naming a plain x.y.z version. */
export function feedVersion(body: string): string | undefined {
  let value: unknown;
  try { value = JSON.parse(body); } catch { return undefined; }
  const version = value && typeof value === "object" ? (value as { version?: unknown }).version : undefined;
  return typeof version === "string" && /^\d+\.\d+\.\d+$/.test(version) ? version : undefined;
}

/**
 * Reads the feed. GitHub answers `latest/download` with a redirect to its asset store, so redirects are
 * followed, but only over https. The read is bounded in time and size, and every failure is a sentence.
 */
export async function readLatestRelease(fetchImpl: typeof fetch = fetch, now = () => Date.now(), timeoutMs = 15_000): Promise<LatestRelease> {
  let response: Response;
  try {
    response = await fetchImpl(DESKTOP_FEED, { headers: { Accept: "application/json", "User-Agent": "Cotal-desktop" }, signal: AbortSignal.timeout(timeoutMs), redirect: "follow" });
  } catch { return { failure: FEED_FAILURE.unreachable, checkedAt: now() }; }
  // A redirect may only land on https: never a downgrade to plain http.
  if (response.redirected && !response.url.startsWith("https://")) { await response.body?.cancel().catch(() => {}); return { failure: FEED_FAILURE.unreadable, checkedAt: now() }; }
  if (!response.ok) { await response.body?.cancel().catch(() => {}); return { failure: FEED_FAILURE.answered, checkedAt: now() }; }
  let body = "";
  try {
    if (!response.body) return { failure: FEED_FAILURE.unreadable, checkedAt: now() };
    const decoder = new TextDecoder();
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        body += decoder.decode(value, { stream: true });
        if (body.length > MAX_FEED_BYTES) return { failure: FEED_FAILURE.unreadable, checkedAt: now() };
      }
    } finally { await reader.cancel().catch(() => {}); }
  } catch { return { failure: FEED_FAILURE.unreachable, checkedAt: now() }; }
  const version = feedVersion(body);
  return version ? { version, checkedAt: now() } : { failure: FEED_FAILURE.unreadable, checkedAt: now() };
}
