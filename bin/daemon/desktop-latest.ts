/** GitHub Latest names the published installer release even when there is no signed update manifest. */
export const DESKTOP_FEED = "https://github.com/Cotal-AI/Cotal/releases/latest";
const RELEASE_TAG = "https://github.com/Cotal-AI/Cotal/releases/tag/v";

/** What the window shows: the version, or one plain sentence saying why there is none. */
export type LatestRelease = { readonly version: string; readonly checkedAt: number } | { readonly failure: string; readonly checkedAt: number };

export const FEED_FAILURE = {
  unreachable: "Cotal could not reach the release feed. Check this computer's internet connection, then check again.",
  answered: "The release feed answered with an error. Check again later.",
  unreadable: "Cotal could not read the release feed. Check again later.",
} as const;

/** Read the fixed release URL's redirect without fetching the page or trusting a manifest for installation. */
export async function readLatestRelease(fetchImpl: typeof fetch = fetch, now = () => Date.now(), timeoutMs = 15_000): Promise<LatestRelease> {
  let response: Response;
  try {
    response = await fetchImpl(DESKTOP_FEED, { method: "HEAD", redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
  } catch { return { failure: FEED_FAILURE.unreachable, checkedAt: now() }; }
  if (response.status >= 400) return { failure: FEED_FAILURE.answered, checkedAt: now() };
  const location = URL.parse(response.headers.get("location") ?? "", DESKTOP_FEED);
  const version = response.status >= 300 && response.status < 400 && location?.href.startsWith(RELEASE_TAG) ? location.href.slice(RELEASE_TAG.length) : undefined;
  if (!version || version.length > 64 || !/^\d+\.\d+\.\d+$/.test(version)) return { failure: FEED_FAILURE.unreadable, checkedAt: now() };
  return { version, checkedAt: now() };
}
