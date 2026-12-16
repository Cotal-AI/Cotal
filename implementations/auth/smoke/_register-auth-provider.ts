/**
 * Preloaded into the live conformance suite's own process (`tsx --import`) when it runs on the
 * user-auth mesh, the way the `cotal` binary includes the auth package. Importing the package
 * registers its `auth-provider`, which the suite's owner client resolves by name to sign in.
 * `packages/workspace/smoke/live-conformance/run.sh` names this file; no workspace code imports it.
 */
import "../src/index.js";
