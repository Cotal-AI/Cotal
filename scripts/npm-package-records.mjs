import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { closureFromConfig } from "./verify-publish-closure.mjs";
import { publicationMap, withinPublicationBudget } from "./publication-budget.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const REGISTRY = "https://registry.npmjs.org";
const READ_LIMIT_MS = 6_000;
const TOTAL_DEADLINE_MS = 15_000;
const RETRY_DELAY_MS = 1_000;
const CONCURRENCY = 8;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function gitInRepository(args) {
  return execFileSync("git", args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1 << 26 });
}

function workspacePattern(pattern) {
  if (pattern.startsWith("!") || pattern.includes("**")) throw new Error(`pnpm-workspace.yaml pattern ${pattern} is not supported by the record check`);
  return new RegExp(`^${pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]+")}$`);
}

/** The public members of the fixed group at `commit`, read from git alone so the answer does not depend on any version. */
export function publishableNamesAt(commit, git = gitInRepository) {
  const fixed = closureFromConfig(git(["show", `${commit}:.changeset/config.json`]));
  const patterns = (YAML.parse(git(["show", `${commit}:pnpm-workspace.yaml`])).packages ?? []).map(workspacePattern);
  const manifests = new Map();
  for (const file of git(["ls-tree", "-r", "--name-only", commit]).split("\n")) {
    if (!file.endsWith("/package.json")) continue;
    const dir = file.slice(0, -"/package.json".length);
    if (!patterns.some((pattern) => pattern.test(dir))) continue;
    const manifest = JSON.parse(git(["show", `${commit}:${file}`]));
    manifests.set(manifest.name, manifest.private === true);
  }
  const unknown = fixed.filter((name) => !manifests.has(name));
  if (unknown.length) throw new Error(`fixed group names without a workspace package.json at ${commit.slice(0, 9)}: ${unknown.join(", ")}`);
  return fixed.filter((name) => !manifests.get(name));
}

function reasonOf(error) {
  if (error instanceof SyntaxError) return "answer was not JSON";
  if (/deadline/.test(error?.message ?? "")) return "no answer in time";
  return error?.cause?.code ?? error?.message ?? String(error);
}

async function readRecord(name, { registryBase, fetchImpl, deadline }) {
  try {
    return await withinPublicationBudget(async (signal) => {
      const response = await fetchImpl(`${registryBase}/${encodeURIComponent(name)}`, {
        method: "GET",
        headers: { Accept: "application/vnd.npm.install-v1+json" },
        redirect: "manual",
        signal,
      });
      if (response.status === 404) return { state: "missing" };
      if (response.status !== 200) return { state: "unreadable", why: `HTTP ${response.status}` };
      const body = await response.json();
      if (body?.name !== name) return { state: "unreadable", why: "answer names another package" };
      return { state: Object.keys(body.versions ?? {}).length > 0 ? "present" : "missing" };
    }, deadline, READ_LIMIT_MS);
  } catch (error) {
    return { state: "unreadable", why: reasonOf(error) };
  }
}

async function readWithRetry(name, context) {
  const first = await readRecord(name, context);
  if (first.state !== "unreadable") return first;
  await sleep(context.retryDelayMs);
  return readRecord(name, context);
}

const missingMessage = (names) => [
  `no npm record for ${names.join(", ")}`,
  "1. A package owner publishes the first version once: npm publish --access=public",
  "2. The owner adds the trusted publisher to each package: repository Cotal-AI/Cotal, workflow changesets.yml, environment npm-publish. After both steps, run it again.",
  "The publish workflow cannot create a new package. See docs/release.md#adding-a-publishable-package",
].join("\n");

const unreadableMessage = (readings) => [
  `npm record for ${readings.join(", ")} could not be read`,
  "The registry did not answer, so nothing is assumed about them. Run it again when it answers.",
].join("\n");

/** The line `pnpm release:cut` prints for a refused record read: the headline carries the consequence, the steps follow. */
export function cutRefusal(error) {
  const [headline, ...steps] = error.message.split("\n");
  return [`refused: ${headline}; nothing was merged`, ...steps].join("\n");
}

/**
 * Reads the npm record of every name with unauthenticated GETs and throws unless each one holds a version.
 * A registry that does not answer is never read as a missing record: it is retried once, then refused as unreadable.
 */
export async function assertPackageRecords({
  names,
  registryBase = REGISTRY,
  fetchImpl = fetch,
  deadline = Date.now() + TOTAL_DEADLINE_MS,
  retryDelayMs = RETRY_DELAY_MS,
}) {
  if (names.length === 0) throw new Error("the release has no public package to read an npm record for");
  const context = { registryBase, fetchImpl, deadline, retryDelayMs };
  const results = await publicationMap(names, CONCURRENCY, (name) => readWithRetry(name, context));
  const missing = names.filter((_, index) => results[index].state === "missing");
  if (missing.length) throw new Error(missingMessage(missing));
  const unreadable = names.flatMap((name, index) => results[index].state === "unreadable" ? [`${name} (${results[index].why})`] : []);
  if (unreadable.length) throw new Error(unreadableMessage(unreadable));
}
