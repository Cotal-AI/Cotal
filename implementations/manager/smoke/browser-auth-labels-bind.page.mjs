import { openBrowserEndpointCaller } from "@cotal-ai/core/browser-control";

export async function checkClassHandoff(caller, options, contracts, channel, sent, observe) {
  const boundTo = caller.service.responder;
  const switched = await fetch("/restart-auth", { method: "POST" });
  if (!switched.ok) throw new Error(`auth restart answered ${switched.status}`);
  const successor = await openBrowserEndpointCaller({ ...options, contracts });
  const before = sent.label;
  const result = await observe(() => caller.invoke("label-add", { channel, tag: "must-not-store" }));
  const published = sent.label - before;
  const lastBind = sent.binds.at(-1);
  const readback = await observe(() => successor.invoke("label-list", { channel }));
  return { boundTo, successor: successor.service.responder, result, published, lastBind, readback,
    invalidOutput: await checkOutputValidation(successor, options.nc, channel, observe) };
}

async function checkOutputValidation(caller, nc, channel, observe) {
  const subscribe = nc.subscribe;
  let altered = false;
  nc.subscribe = function (subject, opts) {
    if (!opts?.callback) return subscribe.call(this, subject, opts);
    return subscribe.call(this, subject, { ...opts, callback: (error, msg) => {
      if (!error && msg.data.length && msg.subject.includes(".reply.auth.")) {
        const reply = JSON.parse(new TextDecoder().decode(msg.data));
        if (reply.id === "invalid-browser-output" && reply.ok) {
          altered = true;
          const data = new TextEncoder().encode(JSON.stringify({ ...reply, data: { channel, labelVersion: "invalid", labels: [] } }));
          opts.callback(error, { subject: msg.subject, headers: msg.headers, data });
          return;
        }
      }
      opts.callback(error, msg);
    } });
  };
  try {
    const observation = await observe(() => caller.invoke("label-list", { channel }, { id: "invalid-browser-output" }));
    return { altered, observation };
  } finally { nc.subscribe = subscribe; }
}
