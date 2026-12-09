import { openBrowserEndpointCaller } from "@cotal-ai/core/browser-control";

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function checkOpenBudget(options) {
  const { nc } = options;
  const request = nc.request;
  const digest = crypto.subtle.digest;
  const abort = new AbortController();
  const reason = new Error("browser cancelled the open");
  let readCount = 0;
  const accepted = subject => subject.startsWith("$JS.API.DIRECT.GET.KV_cotal_accepted_");
  const heldRead = async (deadlineMs, controller) => {
    let release, timeout, reads = 0;
    const pending = new Promise(resolve => { release = resolve; });
    nc.request = async (subject, data, opts) => {
      if (!accepted(subject)) return request.call(nc, subject, data, opts);
      reads++;
      timeout = opts.timeout;
      if (controller) setTimeout(() => controller.abort(reason), 0);
      await pending;
      throw new Error("fixture released the accepted read");
    };
    const started = performance.now();
    const open = openBrowserEndpointCaller({ ...options, deadlineMs, signal: controller?.signal }).then(
      () => ({ opened: true }), error => ({ code: error.code, outcome: error.outcome, cancelled: error === reason }));
    try {
      const observed = await Promise.race([open, delay(deadlineMs + 200).then(() => null)]);
      return { observed, elapsedMs: performance.now() - started, deadlineMs, timeout, reads };
    } finally { release(); await open; }
  };
  try {
    const deadline = await heldRead(250);

    let hashRelease;
    const hashHeld = new Promise(resolve => { hashRelease = resolve; });
    const duringHash = new AbortController();
    let sawHash;
    let finishedHash;
    const hashing = new Promise(resolve => { sawHash = resolve; });
    const hashFinished = new Promise(resolve => { finishedHash = resolve; });
    crypto.subtle.digest = async (...args) => {
      sawHash();
      await hashHeld;
      try { return await digest.apply(crypto.subtle, args); }
      finally { finishedHash(); }
    };
    nc.request = async (subject, data, opts) => {
      if (!accepted(subject)) return request.call(nc, subject, data, opts);
      readCount++;
      throw new Error("unexpected accepted read after hash cancellation");
    };
    const hash = openBrowserEndpointCaller({ ...options, signal: duringHash.signal }).catch(error => error === reason);
    if (await Promise.race([hashing.then(() => true), hash.then(() => false)]) !== true)
      throw new Error("class open did not reach the applied digest hook");
    duringHash.abort(reason);
    const hashSettled = await Promise.race([hash, delay(250).then(() => false)]);
    hashRelease();
    await hash;
    await hashFinished;
    // Let the digest's continuation reach the accepted-read boundary.
    await delay(0);
    const hashReads = readCount;
    crypto.subtle.digest = digest;

    return { deadline, hashSettled, hashReads, readAborted: await heldRead(1500, abort) };
  } finally {
    nc.request = request;
    crypto.subtle.digest = digest;
  }
}
