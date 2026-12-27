param([string]$Mode, [string]$Name, [string]$Node, [string]$Program, [string]$Ready)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class WorkJob {
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern IntPtr OpenJobObject(uint access, bool inherit, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool member);
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll")]
    public static extern IntPtr GetCurrentProcess();
    [DllImport("advapi32.dll", SetLastError = true)]
    public static extern bool SetKernelObjectSecurity(IntPtr handle, uint security, IntPtr descriptor);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern bool ConvertStringSecurityDescriptorToSecurityDescriptor(string sddl, uint version, out IntPtr descriptor, IntPtr size);
    [DllImport("kernel32.dll")]
    public static extern IntPtr LocalFree(IntPtr pointer);
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool CloseHandle(IntPtr handle);
    public static void Check(bool success) {
        if (!success) throw new Win32Exception(Marshal.GetLastWin32Error());
    }
    public static void DenyDuplication() {
        IntPtr descriptor;
        string user = System.Security.Principal.WindowsIdentity.GetCurrent().User.Value;
        Check(ConvertStringSecurityDescriptorToSecurityDescriptor("D:P(D;;0x0040;;;" + user + ")(A;;0x00101001;;;" + user + ")", 1, out descriptor, IntPtr.Zero));
        try { Check(SetKernelObjectSecurity(GetCurrentProcess(), 4, descriptor)); }
        finally { LocalFree(descriptor); }
    }
    public static string Inspect(string name, int pid) {
        IntPtr job = OpenJobObject(4, false, name);
        int error = Marshal.GetLastWin32Error();
        if (job == IntPtr.Zero) return "open error " + error;
        try {
            IntPtr process = OpenProcess(0x1000, false, pid);
            Check(process != IntPtr.Zero);
            try {
                bool member;
                Check(IsProcessInJob(process, job, out member));
                return member ? "member" : "outside";
            } finally { CloseHandle(process); }
        } finally { CloseHandle(job); }
    }
}
'@

if ($Mode -eq 'inspect') {
    [WorkJob]::Inspect($Name, [int]$Node)
    exit 0
}

if ($Mode -eq 'holder') {
    $job = [WorkJob]::CreateJobObject([IntPtr]::Zero, $Name)
    [WorkJob]::Check($job -ne [IntPtr]::Zero)
    [IO.File]::WriteAllText($Ready, "ready")
    while ($true) { Start-Sleep -Seconds 1 }
}

if ($Mode -eq 'deny') {
    [WorkJob]::DenyDuplication()
    [IO.File]::WriteAllText($Ready, "ready")
    $null = [Console]::ReadLine()
    exit 0
}

$job = [WorkJob]::OpenJobObject(1, $false, $Name)
[WorkJob]::Check($job -ne [IntPtr]::Zero)
try { [WorkJob]::Check([WorkJob]::AssignProcessToJobObject($job, [WorkJob]::GetCurrentProcess())) }
finally { [void][WorkJob]::CloseHandle($job) }
& $Node $Program
exit $LASTEXITCODE
