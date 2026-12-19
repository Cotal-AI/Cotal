import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { test } from "node:test";
import YAML from "yaml";
import { addedPublishableNames, checkNewPackageRecords } from "./check-new-package-records.mjs";
import { repository, tree } from "./records-test-repository.mjs";

const manifests = {
  bin: { name: "cotal-ai", version: "1.0.0" },
  "packages/core": { name: "@cotal-ai/core", version: "1.0.0" },
  "implementations/later": { name: "@cotal-ai/later", version: "1.0.0", private: true },
  "implementations/extra": { name: "@cotal-ai/extra", version: "1.0.0" },
};
const base = tree(["cotal-ai", "@cotal-ai/core", "@cotal-ai/later"], manifests);
const withExtra = tree(["cotal-ai", "@cotal-ai/core", "@cotal-ai/later", "@cotal-ai/extra"], manifests);
const laterPublic = tree(["cotal-ai", "@cotal-ai/core", "@cotal-ai/later"], { ...manifests, "implementations/later": { name: "@cotal-ai/later", version: "1.0.0" } });

function fixture(commits) {
  const repo = repository(commits);
  return { ...repo, done: () => rmSync(repo.dir, { recursive: true, force: true }) };
}

const refusingFetch = () => { throw new Error("the registry must not be read"); };

test("a pull request that adds no public package reads nothing and passes", async () => {
  const { shas, git, done } = fixture([base, base]);
  try {
    const lines = [];
    await checkNewPackageRecords(shas[0], shas[1], { git, fetchImpl: refusingFetch, log: (line) => lines.push(line) });
    assert.deepEqual(lines, ["no public package was added to the fixed group"]);
  } finally { done(); }
});

test("a package added to the fixed group, or made public, is new since the base", () => {
  const { shas, git, done } = fixture([base, withExtra, laterPublic]);
  try {
    assert.deepEqual(addedPublishableNames(shas[0], shas[1], git), ["@cotal-ai/extra"]);
    assert.deepEqual(addedPublishableNames(shas[0], shas[2], git), ["@cotal-ai/later"]);
    assert.deepEqual(addedPublishableNames(shas[1], shas[0], git), []);
  } finally { done(); }
});

test("an added package with no npm record fails with the same message as the cut", async () => {
  const { shas, git, done } = fixture([base, withExtra]);
  try {
    const asked = [];
    const fetchImpl = async (url) => { asked.push(String(url)); return { status: 404, json: async () => ({}) }; };
    await assert.rejects(
      () => checkNewPackageRecords(shas[0], shas[1], { git, fetchImpl, registryBase: "https://registry.example", log: () => {} }),
      (error) => error.message.startsWith("no npm record for @cotal-ai/extra\n1. A package owner publishes the first version once: npm publish --access=public\n2. The owner adds the trusted publisher"),
    );
    assert.deepEqual(asked, ["https://registry.example/%40cotal-ai%2Fextra"]);
  } finally { done(); }
});

test("an added package with an npm record passes, and an unreadable registry fails", async () => {
  const { shas, git, done } = fixture([base, withExtra]);
  try {
    const present = async () => ({ status: 200, json: async () => ({ name: "@cotal-ai/extra", versions: { "1.0.0": {} } }) });
    await checkNewPackageRecords(shas[0], shas[1], { git, fetchImpl: present, retryDelayMs: 0, log: () => {} });
    const down = async () => ({ status: 503, json: async () => ({}) });
    await assert.rejects(() => checkNewPackageRecords(shas[0], shas[1], { git, fetchImpl: down, retryDelayMs: 0, log: () => {} }), /could not be read/);
  } finally { done(); }
});

test("the Docs pull request job runs the guard on the base and head commits and holds no secret", () => {
  const text = readFileSync(new URL("../.github/workflows/docs.yml", import.meta.url), "utf8");
  const workflow = YAML.parse(text);
  const job = workflow.jobs["pull-request-build"];
  assert.equal(job.if, "github.event_name == 'pull_request'");
  const guard = job.steps.find((step) => step.run?.includes("check-new-package-records.mjs"));
  assert(guard, "the guard step is missing");
  assert.match(guard.run, /git fetch --no-tags --depth=1 origin "\$BASE"\n.*check-new-package-records\.mjs "\$BASE" HEAD/);
  assert.equal(guard.env.BASE, "${{ github.event.pull_request.base.sha }}");
  assert(job.steps.indexOf(guard) > job.steps.findIndex((step) => step.run === "pnpm install --frozen-lockfile"), "the guard imports yaml, so it follows the install");
  assert(!/secrets\./.test(JSON.stringify(job)), "the pull request job must not read a secret");
  for (const path of ["bin/package.json", "packages/*/package.json", "implementations/*/package.json", "extensions/*/package.json"]) {
    assert(workflow.on.pull_request.paths.includes(path), path);
  }
  assert(workflow.on.pull_request.paths.includes(".changeset/config.json"));
  assert(workflow.on.pull_request.paths.includes("scripts/check-new-package-records.mjs"));
  assert(workflow.on.pull_request.paths.includes("scripts/npm-package-records.mjs"));
});
