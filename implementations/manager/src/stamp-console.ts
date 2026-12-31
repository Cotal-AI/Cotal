// The supervisor's output IS `.cotal/manager.<key>.log` when detached (manager-proc.ts opens that
// file and redirects this process's stdio onto it), and a log whose only temporal information is
// line order cannot say when a seat was reaped without opening every seat's private connector log.
// Stamping here, once, covers every `console.log`/`console.error` call in this daemon
// process, including the 100+ sites in manager.ts that already run through the global console. A
// multi-line message (the `manager up` banner) stamps its first line only, since that is where the
// event is. No environment switch, no TTY check, no flag: a foreground `cotal supervise` prints the
// same stamps, and that is fine.
// The background service reads a starting Manager's lines with this time in front (managerStartupLine in
// bin/daemon/manager-unit-log.ts).
export function stampConsole(): void {
  const originalLog = console.log.bind(console);
  const originalError = console.error.bind(console);
  console.log = (...args: unknown[]) => originalLog(new Date().toISOString(), ...args);
  console.error = (...args: unknown[]) => originalError(new Date().toISOString(), ...args);
}
