const RELEASES = "https://api.github.com/repos/Cotal-AI/Cotal/releases";

interface ReleaseAsset { readonly name: string; readonly url: string }
interface DesktopRelease { readonly version: string; readonly assets: ReleaseAsset[] }
type LatestRelease = (DesktopRelease | { readonly failure: string }) & { readonly checkedAt: number };

export const FEED_FAILURE = {
  unreachable: "Cotal could not reach the release feed. Check this computer's internet connection, then check again.",
  answered: "The release feed answered with an error. Check again later.",
  unreadable: "Cotal could not read the release feed. Check again later.",
} as const;

const MAX_RELEASE_BYTES = 256 * 1024;
// Leave room for the bridge envelope within the native client's 64 KiB line limit.
const MAX_ASSET_BYTES = 56 * 1024;

function parseRelease(body: string): DesktopRelease {
  const release = JSON.parse(body) as { tag_name?: unknown; draft?: unknown; prerelease?: unknown; assets?: unknown } | null;
  if (!release || typeof release.tag_name !== "string" || release.tag_name.length > 65 || !/^v\d+\.\d+\.\d+$/.test(release.tag_name) ||
      release.draft !== false || release.prerelease !== false || !Array.isArray(release.assets)) throw new Error(FEED_FAILURE.unreadable);
  const rawAssets: ({ state?: unknown; name?: unknown; browser_download_url?: unknown } | null)[] = release.assets;
  const assets = rawAssets.flatMap(asset => {
    if (asset?.state !== "uploaded" || typeof asset.name !== "string" || typeof asset.browser_download_url !== "string") return [];
    return [{ name: asset.name, url: asset.browser_download_url }];
  });
  if (Buffer.byteLength(JSON.stringify(assets)) > MAX_ASSET_BYTES) throw new Error(FEED_FAILURE.unreadable);
  return { version: release.tag_name.slice(1), assets };
}

async function releaseBody(response: Response): Promise<string> {
  if (!response.body) throw new Error(FEED_FAILURE.unreadable);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0, body = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return body + decoder.decode();
      bytes += value.byteLength;
      if (bytes > MAX_RELEASE_BYTES) throw new Error(FEED_FAILURE.unreadable);
      body += decoder.decode(value, { stream: true });
    }
  } finally { await reader.cancel().catch(() => {}); }
}

async function readRelease(resource: string, fetchImpl: typeof fetch, timeoutMs: number): Promise<DesktopRelease> {
  const signal = AbortSignal.timeout(timeoutMs);
  let response: Response;
  try {
    response = await fetchImpl(`${RELEASES}/${resource}`, { headers: { Accept: "application/vnd.github+json", "User-Agent": "Cotal-desktop" }, signal, redirect: "error" });
  } catch { throw new Error(FEED_FAILURE.unreachable); }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(FEED_FAILURE.answered);
  }
  try { return parseRelease(await releaseBody(response)); }
  catch { throw new Error(signal.aborted ? FEED_FAILURE.unreachable : FEED_FAILURE.unreadable); }
}

/** Use the public release record even when the signed updater manifest is absent. */
export async function readLatestRelease(fetchImpl: typeof fetch = fetch, now = () => Date.now(), timeoutMs = 15_000): Promise<LatestRelease> {
  try { return { ...await readRelease("latest", fetchImpl, timeoutMs), checkedAt: now() }; }
  catch (error) { return { failure: (error as Error).message, checkedAt: now() }; }
}

export async function readReleaseAssets(version: string): Promise<ReleaseAsset[]> {
  const release = await readRelease(`tags/v${version}`, fetch, 5_000);
  if (release.version !== version) throw new Error(FEED_FAILURE.unreadable);
  return release.assets;
}
