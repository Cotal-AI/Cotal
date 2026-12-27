/** The bundled Linux node-pty can import on musl but crash the manager on its first spawn. */
export function ptyPlatformRefusal(): string | undefined {
  if (process.platform !== "linux") return undefined;
  const report = process.report as NodeJS.ProcessReport & { excludeNetwork: boolean };
  const { excludeNetwork } = report;
  report.excludeNetwork = true;
  try {
    const { header } = report.getReport() as { header: { glibcVersionRuntime?: string; glibcVersionCompiler?: string } };
    // A statically linked glibc Node may only report the compiler's glibc version.
    const glibc = header.glibcVersionRuntime ?? header.glibcVersionCompiler;
    if (typeof glibc === "string" && /^\d+\.\d+(?:\.\d+)*$/.test(glibc)) return undefined;
  } finally { report.excludeNetwork = excludeNetwork; }
  return "Cotal's built-in PTY runtime requires glibc on Linux. Alpine and other musl distributions cannot start this runtime. Use a glibc distribution or container such as Debian, Ubuntu, or Fedora.";
}
