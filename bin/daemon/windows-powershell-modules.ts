/** Load only the system modules a fixed Cotal script needs. Automatic command discovery can
 * stall in the reduced environment of the Windows background service. */
export function windowsPowerShellModules(...modules: ("Utility" | "Management" | "Security" | "ScheduledTasks")[]): string {
  return [
    "$ErrorActionPreference='Stop'",
    "$PSModuleAutoLoadingPreference='None'",
    ...modules.flatMap(module => {
      const name = module === "ScheduledTasks" ? module : `Microsoft.PowerShell.${module}`;
      return [
        `$manifest=[IO.Path]::Combine($PSHOME,'Modules','${name}','${name}.psd1')`,
        `if(![IO.File]::Exists($manifest)){throw 'Windows PowerShell module ${name} is missing.'}`,
        "Import-Module $manifest",
      ];
    }),
  ].join("\n") + "\n";
}
