#!/usr/bin/env node
/**
 * Usage: node scripts/check-new-package-records.mjs <base-sha> <head-sha>
 *
 * Fails a pull request that adds a public package to the fixed group, or makes a private one public,
 * while npm holds no record of it. A pull request that adds no such package reads nothing and passes.
 * It reads the registry with unauthenticated GETs and needs no secret.
 */
import { assertPackageRecords, publishableNamesAt } from "./npm-package-records.mjs";
import { isMainEntry } from "./main-entry.mjs";

/** The names `head` publishes that `base` did not. A package already public at `base` is not asked about again. */
export function addedPublishableNames(base, head, git) {
  const had = new Set(publishableNamesAt(base, git));
  return publishableNamesAt(head, git).filter((name) => !had.has(name));
}

export async function checkNewPackageRecords(base, head, { log = console.log, git, ...options } = {}) {
  const added = addedPublishableNames(base, head, git);
  if (added.length === 0) {
    log("no public package was added to the fixed group");
    return;
  }
  log(`checking the npm record of ${added.join(", ")}`);
  await assertPackageRecords({ ...options, names: added });
  log("every added package has an npm record");
}

if (isMainEntry(import.meta.url)) {
  const [base, head] = process.argv.slice(2);
  if (!base || !head) {
    console.error("usage: node scripts/check-new-package-records.mjs <base-sha> <head-sha>");
    process.exit(2);
  }
  checkNewPackageRecords(base, head).catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
