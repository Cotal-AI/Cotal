import { appendFileSync } from "node:fs";
import { registerHooks } from "node:module";

const native = import.meta.resolve("@nats-io/transport-node");
const source = `
  import { appendFileSync } from "node:fs";
  import { connect as nativeConnect } from ${JSON.stringify(native)};
  export * from ${JSON.stringify(native)};
  export function connect(opts) {
    const { name, tls } = opts ?? {};
    appendFileSync(process.env.COTAL_DIAL_TRACE, JSON.stringify({ name, tls: tls !== undefined }) + "\\n");
    return nativeConnect(opts);
  }
`;
const shim = `data:text/javascript,${encodeURIComponent(source)}`;
appendFileSync(process.env.COTAL_DIAL_TRACE, "");
registerHooks({ resolve(specifier, context, next) {
  return specifier === "@nats-io/transport-node" ? { url: shim, shortCircuit: true } : next(specifier, context);
} });
