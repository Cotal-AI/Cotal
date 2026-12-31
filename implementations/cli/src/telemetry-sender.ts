const SEND_TIMEOUT_MS = 1_500;
const remaining = SEND_TIMEOUT_MS - performance.now();
const handoff = process.env.COTAL_TELEMETRY_HANDOFF;
delete process.env.COTAL_TELEMETRY_HANDOFF;

if (handoff && remaining > 0) {
  // The hard deadline also covers a stalled connection or pending response stream.
  const deadline = setTimeout(() => process.exit(0), remaining);
  try {
    const { url, bodies } = JSON.parse(handoff) as { url: string; bodies: string[] };
    for (const body of bodies) {
      try {
        const reply = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body });
        void reply.body?.cancel().catch(() => {});
      } catch { /* A failed post does not stop the next event. */ }
    }
  } catch { /* This process only handles a best-effort handoff. */ }
  clearTimeout(deadline);
  process.exit(0);
}

export {};
