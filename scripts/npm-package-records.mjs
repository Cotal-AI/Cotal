/**
 * Read whether npm holds a record for each package of a release, before anything is merged.
 *
 * The publish job authenticates through trusted publishing, which cannot create a package: a name
 * npm has never seen is refused with E404 on PUT, after earlier waves were already published. This
 * census only reads, without credentials, so `release:cut` can refuse before the version PR merges.
 * Any answer other than 200 (present) or 404 (absent) is unknown and throws.
 */
export const NPM_REGISTRY = "https://registry.npmjs.org";

const recordUrl = (registry, name) => `${registry.replace(/\/$/, "")}/${name.replace("/", "%2f")}`;

export async function npmRecordCensus(names, { registry = NPM_REGISTRY, fetchImpl = fetch, timeoutMs = 15_000 } = {}) {
  const answers = await Promise.all(names.map(async (name) => {
    let response;
    try {
      response = await fetchImpl(recordUrl(registry, name), {
        headers: { accept: "application/vnd.npm.install-v1+json" },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (cause) {
      throw new Error(`npm record for ${name} could not be read`, { cause });
    }
    await response.body?.cancel();
    if (response.status !== 200 && response.status !== 404) {
      throw new Error(`npm answered ${response.status} for ${name}; its record is unknown`);
    }
    return { name, present: response.status === 200 };
  }));
  return {
    present: answers.filter((a) => a.present).map((a) => a.name),
    missing: answers.filter((a) => !a.present).map((a) => a.name),
  };
}

export function missingRecordsRefusal(missing) {
  return `refused: npm has no record for ${missing.join(", ")}, and trusted publishing cannot create a package. ` +
    "A package owner publishes its first version by hand, then adds the trusted publisher " +
    "(repository Cotal-AI/Cotal, workflow changesets.yml, environment npm-publish); nothing was merged";
}
