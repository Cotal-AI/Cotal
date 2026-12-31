/** Run a step that prints nothing itself, and say at intervals that it is still going, so nobody takes it for a hang. */
export async function stillWorking<T>(out: (line: string) => void, doing: string, work: () => Promise<T>, everyMs = 15_000): Promise<T> {
  const begun = Date.now();
  const timer = setInterval(() => out(`still ${doing}, ${Math.round((Date.now() - begun) / 1000)} s so far`), everyMs);
  try { return await work(); }
  finally { clearInterval(timer); }
}
