import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const origin = "https://cotal.cloud";
const digest = /^sha256:[0-9a-f]{64}$/;

export async function checkServedManager(candidate, published, request = fetch) {
  if (![candidate, published].every(value => typeof value === "string" && digest.test(value))) {
    throw new Error("Missing or invalid Manager contract digest in release candidate or published Manager");
  }
  if (candidate === published) return;

  async function get(path) {
    const response = await request(origin + path, {
      redirect: "error", signal: AbortSignal.timeout(10_000),
      headers: { "User-Agent": "ReleaseCompatibilityCheck/1.0", "Cache-Control": "no-cache" },
    });
    if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
    return response;
  }

  try {
    const manifest = await (await get("/manager-contracts.json")).json();
    if (manifest?.v !== 1 || typeof manifest.module !== "string" || !/^\/assets\/manager-contracts-[\w-]+\.js$/.test(manifest.module)) {
      throw new Error("invalid Manager contract manifest");
    }
    const text = await (await get(manifest.module)).text();
    if (!text.includes(JSON.stringify(candidate))) throw new Error(`${manifest.module} lacks the new digest`);
  } catch (error) {
    throw new Error(`Cannot publish Manager contract ${candidate}: ${error.message}. Verify the served Cloud dashboard before retrying.`, { cause: error });
  }
}

if (import.meta.main) {
  const [file, prefix] = process.argv.slice(2);
  const { manager } = JSON.parse(readFileSync(file, "utf8"));
  const { managerBrowserContractSource } = await import(pathToFileURL(join(prefix, "node_modules/@cotal-ai/manager/dist/manager-service-contract.js")));
  const published = managerBrowserContractSource().clusterDigest;
  await checkServedManager(manager, published);
  console.log(`Manager contract ${manager}: ${manager === published ? "unchanged" : "served by Cloud"}`);
}
