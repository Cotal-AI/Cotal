import { execFile } from "node:child_process";
import { nativeRun } from "./install-native-run.js";
import { processBirth } from "./lifetime.js";

const flags = ["--user", "--no-ask-password", "--no-pager"];
const stages = [
  "Preparing the Linux daemon owner runtime",
  "preparing the worker runtime",
  "worker runtime retained",
  "systemd started the worker process",
  "worker authenticated",
  "worker initialized",
  "Daemon worker verified retained Managers",
  "Daemon worker activated; restoring machine connections",
];

function progress(text: string): number {
  const stage = stages.indexOf(text.replace(/^Daemon worker [0-9][0-9A-Za-z.+-]*: /, ""));
  if (stage !== -1) return stage + 1;
  const match = /^Daemon restored (\d+) of (\d+) remembered connections$/.exec(text);
  if (!match) return 0;
  const done = Number(match[1]), total = Number(match[2]);
  return Number.isSafeInteger(done) && Number.isSafeInteger(total) && done > 0 && done <= total ? stages.length + done : 0;
}

/** systemctl retains the exact submitted job and reports its terminal result. Status can only
 * extend that wait for an invocation observed while this same job is still pending. */
export function observeSystemdStart(unit: string, env: NodeJS.ProcessEnv, initialMs: number, silenceMs: number, advanced: (extensionMs: number) => void): Promise<{ failed: boolean; detail: string }> {
  return new Promise(resolve => {
    let deadline = performance.now() + initialMs;
    let evidence = "no startup checkpoint received";
    let identity: string | undefined, job: string | undefined, high = 0;
    let silenceDetail: string | undefined;
    const command = execFile("systemctl", [...flags, "start", unit], { env, maxBuffer: 32 * 1024, windowsHide: true }, (error, _stdout, stderr) => {
      clearInterval(watch);
      const failure = stderr.trim().replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 300);
      const detail = failure || "systemctl did not confirm the start";
      resolve({ failed: !!error || silenceDetail !== undefined, detail: silenceDetail ?? `${detail}. Last evidence: ${evidence}` });
    });
    const watch = setInterval(() => {
      try {
        const reply = nativeRun("systemctl", [...flags, "show", "--property=Id,ActiveState,Job,InvocationID,MainPID,StatusText", unit], env, 5000);
        const fields = new Map<string, string>();
        for (const line of reply.stdout.trimEnd().split("\n")) {
          const at = line.indexOf("=");
          if (at < 1 || /[\x00-\x1f\x7f]/.test(line) || fields.has(line.slice(0, at))) throw new Error("Unverifiable systemd startup sample");
          fields.set(line.slice(0, at), line.slice(at + 1));
        }
        const invocation = fields.get("InvocationID") ?? "", jobId = fields.get("Job") ?? "";
        const pid = Number(fields.get("MainPID"));
        if (reply.status === 0 && fields.get("Id") === unit && fields.get("ActiveState") === "activating"
            && /^[1-9]\d*$/.test(jobId) && /^[a-f0-9]{32}$/.test(invocation) && !/^0+$/.test(invocation)
            && Number.isSafeInteger(pid) && pid > 0) {
          const birth = processBirth(pid);
          if (birth) {
            identity ??= `${invocation}:${pid}:${birth}`;
            job ??= jobId;
            const text = fields.get("StatusText") ?? "";
            const next = progress(text);
            if (job === jobId && identity === `${invocation}:${pid}:${birth}` && next > high) {
              high = next;
              evidence = text;
              const nextDeadline = performance.now() + silenceMs;
              advanced(Math.max(0, nextDeadline - deadline));
              deadline = nextDeadline;
            }
          }
        }
      } catch { /* An unreadable sample supplies no progress; systemctl still owns the start job. */ }
      if (performance.now() < deadline) return;
      silenceDetail = `no native startup progress for ${(high ? silenceMs : initialMs) / 1000} seconds while waiting for the daemon. Last evidence: ${evidence}`;
      clearInterval(watch);
      command.kill("SIGKILL");
    }, 500);
  });
}
