/** Separate endpoint process for the private admission smoke. All inputs come from its owned fixture. */
import { connect, credsAuthenticator, tokenAuthenticator } from "@nats-io/transport-node";
import { assertServiceRequestAdmitted, authorizeGuestServeGrant, compileContract, mintLifecycleUid,
  serveEndpoint, type GuestServeAuthenticity, type ServiceAuthorityResult, type ServiceRegistration } from "@cotal-ai/core";

type Fixture = {
  servers: string; space: string; sentinelCreds: string; loopbackUrl: string;
  credential: Extract<ServiceAuthorityResult, { state: "credential" }>;
  registration: ServiceRegistration; authenticity: GuestServeAuthenticity; schemaRoot: unknown;
};
type Message = { op: "configure"; useAdmission: boolean; loopbackUrl: string; fault?: "hold" | "hold-between" | "port-probe" | "overlap"; probeUrl?: string } | { op: "release"; loopbackUrl?: string } | { op: "stop" };

process.once("message", (fixture: Fixture) => void run(fixture).catch(error => {
  process.send?.({ event: "error", message: error instanceof Error ? error.message : String(error) });
  process.exitCode = 1;
  process.disconnect?.();
}));

async function run({ servers, space, sentinelCreds, loopbackUrl, credential, registration, authenticity, schemaRoot }: Fixture) {
  const { witness, accessBearer } = credential;
  const contract = compileContract({ root: schemaRoot });
  const grant = await authorizeGuestServeGrant({ accountPublicKey: witness.accountPublicKey, result: credential, registration, authenticity });
  const nonce = mintLifecycleUid();
  const nc = await connect({ servers, name: nonce, inboxPrefix: `_INBOX_${nonce}`, reconnect: false,
    authenticator: [credsAuthenticator(new TextEncoder().encode(sentinelCreds)), tokenAuthenticator(accessBearer)] });
  let useAdmission = true, fault: Extract<Message, { op: "configure" }>["fault"], release: (() => void) | undefined, runs = 0;
  let probeUrl: string | undefined;
  const notify = (event: string, detail: object = {}) => process.send?.({ event, ...detail });
  const wait = async (event: string, subject?: string) => {
    await new Promise<void>(resolve => { release = resolve; notify(event, { subject }); });
    release = undefined;
  };
  const serve = serveEndpoint(nc, space, grant, ["ping", "other"].map(command => ({ command, contract: { input: contract, output: contract },
    handler: async ctx => {
      const subject = ctx.requestSubject;
      const requestFault = fault;
      if (requestFault === "overlap") {
        const send = globalThis.fetch;
        // Suspend the first check after it enters the helper, but before it reaches the authority.
        globalThis.fetch = async (input, init) => {
          globalThis.fetch = send;
          await wait("held-overlap", subject);
          return send(input, init);
        };
        const effect = async () => {
          notify("question", { subject });
          await assertServiceRequestAdmitted(ctx, { loopbackUrl, accessBearer });
          notify("effect", { runs: ++runs });
        };
        try { await Promise.all([effect(), effect()]); }
        finally { globalThis.fetch = send; }
        return {};
      }
      if (useAdmission) {
        if (requestFault === "hold") await wait("held", subject);
        notify("question", { subject });
        const send = globalThis.fetch;
        let fetches = 0;
        if (requestFault === "port-probe") {
          globalThis.fetch = (input, init) => {
            fetches++;
            if (String(input) !== "http://127.0.0.1/service-endpoint-authority") throw new Error("unexpected probe URL");
            return send(new URL("/service-endpoint-authority", loopbackUrl), init);
          };
        }
        try {
          await assertServiceRequestAdmitted(ctx, { loopbackUrl: probeUrl ?? loopbackUrl, accessBearer });
        } finally {
          if (requestFault === "port-probe") {
            globalThis.fetch = send;
            notify("port-probe", { fetches });
          }
        }
      }
      notify("effect", { runs: ++runs });
      if (useAdmission && requestFault === "hold-between") {
        await wait("held-between", subject);
        notify("question", { subject });
        await assertServiceRequestAdmitted(ctx, { loopbackUrl, accessBearer });
        notify("effect", { runs: ++runs });
      }
      return {};
    } })), { public: true });
  const stop = async () => { release?.(); await serve.stop(); await nc.close(); process.disconnect?.(); };
  process.on("message", (message: Message) => {
    if (message.op === "configure") { useAdmission = message.useAdmission; fault = message.fault; loopbackUrl = message.loopbackUrl; probeUrl = message.probeUrl; notify("configured"); }
    else if (message.op === "release") {
      if (message.loopbackUrl !== undefined) loopbackUrl = message.loopbackUrl;
      release?.();
    }
    else void stop();
  });
  process.once("disconnect", () => { void nc.close(); });
  await nc.flush();
  notify("ready");
}
