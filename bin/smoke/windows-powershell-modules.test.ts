import assert from "node:assert/strict";
import { test } from "node:test";
import { windowsPowerShellModules } from "../daemon/windows-powershell-modules.js";

test("fixed Windows scripts load required built-in modules without automatic discovery", () => {
  const script = windowsPowerShellModules("Utility", "Management", "ScheduledTasks", "Security");
  assert.ok(script.startsWith("$ErrorActionPreference='Stop'\n$PSModuleAutoLoadingPreference='None'\n"));
  for (const module of ["Microsoft.PowerShell.Utility", "Microsoft.PowerShell.Management", "ScheduledTasks", "Microsoft.PowerShell.Security"]) {
    assert.ok(script.includes(`[IO.Path]::Combine($PSHOME,'Modules','${module}','${module}.psd1')`));
    assert.ok(script.includes(`if(![IO.File]::Exists($manifest)){throw 'Windows PowerShell module ${module} is missing.'}`));
  }
  assert.equal(script.match(/Import-Module \$manifest/g)?.length, 4);
  assert.doesNotMatch(script, /PSModulePath|PSModuleAnalysisCachePath|[A-Z]:\\/);
});

test("scripts using only core commands do not import unrelated modules", () => {
  assert.equal(windowsPowerShellModules(), "$ErrorActionPreference='Stop'\n$PSModuleAutoLoadingPreference='None'\n");
});
