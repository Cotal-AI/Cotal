/** Run the dashboard's own `web` entry with the auth provider registered, so a smoke can drive its delete route on a user-auth space.
 *  `COTAL_SMOKE_WEB_SIGNIN_TTL_SEC` asks the exchange, which already honours `ttlSec`, for a short-lived sign-in bearer. */
import "../src/index.js";

const signInTtl = Number(process.env.COTAL_SMOKE_WEB_SIGNIN_TTL_SEC);
if (signInTtl > 0) {
  const exchange = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const body = typeof init?.body === "string" && String(input).endsWith("/exchange") ? JSON.parse(init.body) as { view?: string } : undefined;
    return exchange(input, body && body.view === undefined ? { ...init, body: JSON.stringify({ ...body, ttlSec: signInTtl }) } : init);
  };
}

const webModule = String(new URL("../../web/src/web.js", import.meta.url));
const { web } = await import(webModule) as { web(args: never): Promise<void> };
const raw = process.argv.slice(2);
const values: Record<string, string | boolean> = {};
for (let i = 0; i < raw.length; i++) {
  const a = raw[i]!;
  if (!a.startsWith("--")) continue;
  const next = raw[i + 1];
  if (next && !next.startsWith("--")) { values[a.slice(2)] = next; i++; } else values[a.slice(2)] = true;
}
await web({ values, positionals: [], raw } as never);
