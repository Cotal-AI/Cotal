import { CONNECTION_BUCKET_MAX, type ConnectionDistribution } from "@cotal-ai/core";

const bucketLabels = CONNECTION_BUCKET_MAX.map((max, index) => {
  if (index < 10) return String(max);
  const previous = CONNECTION_BUCKET_MAX[index - 1];
  return max === Infinity ? `>${previous}` : `${previous + 1}-${max}`;
});

export function startConnectionReport(write: (line: string) => void) {
  let latest: ConnectionDistribution | undefined;
  let highest = -1;
  let incomplete = 0;
  const timer = setInterval(() => {
    const snapshot = latest;
    const distribution = snapshot === undefined ? "incomplete" : [
      ...bucketLabels.map((label, index) => `${label}:${snapshot.people[index]}`),
      `platform:${snapshot.platform}`,
      `unattributable:${snapshot.unattributable}`,
    ].join(",");
    write(`connection distribution: last=${distribution}; highest=${bucketLabels[highest] ?? "none"}; incomplete sweeps=${incomplete}`);
    highest = -1;
    incomplete = 0;
  }, 60 * 60 * 1_000);
  timer.unref?.();
  return {
    observe(distribution: ConnectionDistribution | undefined): void {
      if (distribution === undefined) { incomplete++; return; }
      latest = distribution;
      highest = Math.max(highest, distribution.people.findLastIndex((count) => count > 0));
    },
    stop(): void { clearInterval(timer); },
  };
}
