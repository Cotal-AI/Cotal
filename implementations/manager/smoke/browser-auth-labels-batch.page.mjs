const batch = "label-list-many";

export async function batchCalls(caller, nc, cfg, sent, observe) {
  const channels = [cfg.hidden, cfg.channel];
  const list = () => caller.invoke(batch, { channels }, { id: "browser-batch-privacy" });
  const wire = [];
  const subscribe = nc.subscribe;
  nc.subscribe = function (subject, opts) {
    if (!opts?.callback) return subscribe.call(this, subject, opts);
    return subscribe.call(this, subject, { ...opts, callback: (error, msg) => {
      if (!error && msg.data.length && msg.subject.includes(".reply.auth.")) {
        const body = new TextDecoder().decode(msg.data);
        if (JSON.parse(body).id === "browser-batch-privacy") wire.push(Array.from(msg.data));
      }
      opts.callback(error, msg);
    } });
  };
  let absent, hidden;
  try {
    absent = await observe(list);
    const seeded = await fetch("/seed-batch", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(caller.caller),
    });
    if (!seeded.ok) throw new Error(`batch fixture seeding answered ${seeded.status}`);
    hidden = await observe(list);
  } finally {
    nc.subscribe = subscribe;
  }
  const large = await observe(() => caller.invoke(batch, { channels: [cfg.channel, ...cfg.large] }));
  const before = sent.label;
  const over = await observe(() => caller.invoke(batch, {
    channels: [cfg.channel, ...Array.from({ length: 50 }, (_, i) => `batch.extra-${i}`)],
  }));
  return { absent, hidden, wire, large, over, publishedOver: sent.label - before };
}
