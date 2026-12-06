import { openBrowserEndpointCaller } from "@cotal-ai/core/browser-control";

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function checkOpenBudget(options) {
  const { nc } = options;
  const request = nc.request;
  const digest = crypto.subtle.digest;
  const abort = new AbortController();
  const reason = new Error("browser cancelled the open");
  let readTimeout;
  let readCount = 0;
  const accepted = subject => subject.startsWith("$JS.API.DIRECT.GET.KV_cotal_accepted_");
  try {
    nc.request = async (subject, data, opts) => {
      if (!accepted(subject)) return request.call(nc, subject, data, opts);
      readTimeout = opts.timeout;
      throw new Error("fixture withheld the accepted row");
    };
    const deadline = await openBrowserEndpointCaller({ ...options, deadlineMs: 100 }).catch(error => error.message);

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

    nc.request = async (subject, data, opts) => {
      if (!accepted(subject)) return request.call(nc, subject, data, opts);
      abort.abort(reason);
      throw new Error("fixture rejected the outstanding read");
    };
    const readAborted = await openBrowserEndpointCaller({ ...options, signal: abort.signal }).catch(error => error === reason);
    return { deadline, readTimeout, hashSettled, hashReads, readAborted };
  } finally {
    nc.request = request;
    crypto.subtle.digest = digest;
  }
}
