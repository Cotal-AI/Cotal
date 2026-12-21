/**
 * The NATS dial observer for the user-view-refusal smoke, preloaded into the CLI child with
 * `--import`. Every TCP transport connect appends the servers it was handed to the file named by
 * SMOKE_DIAL_TRACE, before the real connect runs, so a failed dial is recorded too. A suite can
 * then assert which boundaries a command reached: `clean history` submits its purge over a dialed
 * connection, so a refused view exchange that never dials the broker cannot have purged anything.
 */
import { appendFileSync } from "node:fs";
import { registerHooks } from "node:module";

const trace = process.env.SMOKE_DIAL_TRACE;
globalThis[Symbol.for("cotal.smoke.observe.dials")] = (options) => {
  const servers = Array.isArray(options?.servers) ? options.servers : String(options?.servers ?? "").split(",");
  if (trace) appendFileSync(trace, servers.map((server) => String(server).trim()).filter(Boolean).join(",") + "\n");
};
registerHooks({ resolve(specifier, context, next) {
  if (specifier !== "@nats-io/transport-node") return next(specifier, context);
  const { url } = next(specifier, context);
  const source = 'export * from ' + JSON.stringify(url) + '; import { connect as realConnect } from ' + JSON.stringify(url) + ';'
    + 'export function connect(options) { globalThis[Symbol.for("cotal.smoke.observe.dials")](options); return realConnect(options); }';
  return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true };
} });
