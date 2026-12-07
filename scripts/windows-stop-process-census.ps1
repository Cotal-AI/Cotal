# Run in the same Windows account and elevation context as the stop under investigation.
param([uint32]$ProbePid, [switch]$RunSmoke)
$ErrorActionPreference = 'Stop'
if (!$IsWindows -or ![Environment]::Is64BitProcess) { throw 'Use 64-bit PowerShell on Windows' }

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.Linq;
using System.Runtime.InteropServices;

public static class StopProcessCensus {
    private const uint QueryLimitedInformation = 0x1000;
    private const uint SnapshotProcesses = 2;
    private const int NoMoreFiles = 18;
    private const int SystemProcessInformation = 5;
    private const int LengthMismatch = unchecked((int)0xc0000004);
    private const int BufferLimit = 64 * 1024 * 1024;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct ProcessEntry {
        public uint Size, Usage, Pid;
        public UIntPtr DefaultHeap;
        public uint Module, Threads, ParentPid;
        public int Priority;
        public uint Flags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string Name;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Luid {
        public uint Low;
        public int High;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct LuidAndAttributes {
        public Luid Id;
        public uint Attributes;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct SinglePrivilege {
        public uint Count;
        public LuidAndAttributes Entry;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
    [DllImport("kernel32.dll", SetLastError = true, ExactSpelling = true)]
    private static extern bool Process32FirstW(IntPtr snapshot, ref ProcessEntry entry);
    [DllImport("kernel32.dll", SetLastError = true, ExactSpelling = true)]
    private static extern bool Process32NextW(IntPtr snapshot, ref ProcessEntry entry);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll")]
    private static extern bool ProcessIdToSessionId(uint pid, out uint session);
    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll")]
    private static extern IntPtr GetCurrentProcess();
    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool AdjustTokenPrivileges(IntPtr token, bool disableAll, ref SinglePrivilege state, uint length, IntPtr previous, IntPtr returned);
    [DllImport("advapi32.dll", SetLastError = true, ExactSpelling = true, CharSet = CharSet.Unicode)]
    private static extern bool LookupPrivilegeValueW(string system, string name, out Luid id);
    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool GetTokenInformation(IntPtr token, int informationClass, IntPtr buffer, int capacity, out int returned);

    [UnmanagedFunctionPointer(CallingConvention.Winapi)]
    private delegate int QuerySystemInformation(int informationClass, IntPtr buffer, int capacity, out int returned);

    public class Row {
        public uint Pid { get; set; }
        public string Name { get; set; }
        public uint ParentPid { get; set; }
        public uint? Session { get; set; }
        public long? Birth { get; set; }
    }

    private static Win32Exception LastError(string operation) {
        int error = Marshal.GetLastWin32Error();
        return new Win32Exception(error, operation + " failed (Windows error " + error + ")");
    }

    public static string DebugPrivilege(IntPtr token) {
        Luid debug;
        if (!LookupPrivilegeValueW(null, "SeDebugPrivilege", out debug)) throw LastError("LookupPrivilegeValueW");
        const int TokenPrivileges = 3;
        const uint Enabled = 2;
        int bytes;
        if (GetTokenInformation(token, TokenPrivileges, IntPtr.Zero, 0, out bytes) ||
            Marshal.GetLastWin32Error() != 122 || bytes < sizeof(uint)) throw LastError("Size TokenPrivileges");
        IntPtr buffer = Marshal.AllocHGlobal(bytes);
        try {
            if (!GetTokenInformation(token, TokenPrivileges, buffer, bytes, out bytes)) throw LastError("Read TokenPrivileges");
            int count = Marshal.ReadInt32(buffer), stride = Marshal.SizeOf<LuidAndAttributes>();
            if (count < 0 || count > (bytes - sizeof(uint)) / stride) throw new InvalidOperationException("Invalid token privilege count");
            for (int i = 0; i < count; i++) {
                var privilege = Marshal.PtrToStructure<LuidAndAttributes>(IntPtr.Add(buffer, sizeof(uint) + i * stride));
                if (privilege.Id.Low == debug.Low && privilege.Id.High == debug.High)
                    return (privilege.Attributes & Enabled) != 0 ? "enabled" : "disabled";
            }
            return "absent";
        } finally { Marshal.FreeHGlobal(buffer); }
    }

    public static void DisableDebugPrivilege() {
        const uint TokenAdjustPrivileges = 0x20, TokenQuery = 0x08;
        IntPtr token;
        if (!OpenProcessToken(GetCurrentProcess(), TokenAdjustPrivileges | TokenQuery, out token)) throw LastError("OpenProcessToken");
        try {
            if (DebugPrivilege(token) != "enabled") return;
            Luid debug;
            if (!LookupPrivilegeValueW(null, "SeDebugPrivilege", out debug)) throw LastError("LookupPrivilegeValueW");
            var state = new SinglePrivilege { Count = 1, Entry = new LuidAndAttributes { Id = debug, Attributes = 0 } };
            if (!AdjustTokenPrivileges(token, false, ref state, 0, IntPtr.Zero, IntPtr.Zero) || Marshal.GetLastWin32Error() != 0)
                throw LastError("Disable SeDebugPrivilege");
            if (DebugPrivilege(token) != "disabled") throw new InvalidOperationException("SeDebugPrivilege did not stay disabled");
        } finally { CloseHandle(token); }
    }

    public static string ProcessDebugPrivilege(uint pid) {
        const uint TokenQuery = 0x08;
        IntPtr process = OpenProcess(QueryLimitedInformation, false, pid);
        if (process == IntPtr.Zero) throw LastError("OpenProcess caller");
        try {
            IntPtr token;
            if (!OpenProcessToken(process, TokenQuery, out token)) throw LastError("OpenProcessToken caller");
            try { return DebugPrivilege(token); }
            finally { CloseHandle(token); }
        } finally { CloseHandle(process); }
    }

    public static Row[] Toolhelp() {
        IntPtr snapshot = CreateToolhelp32Snapshot(SnapshotProcesses, 0);
        if (snapshot == new IntPtr(-1)) throw LastError("CreateToolhelp32Snapshot");
        try {
            var rows = new List<Row>();
            var entry = new ProcessEntry { Size = (uint)Marshal.SizeOf<ProcessEntry>() };
            if (!Process32FirstW(snapshot, ref entry)) throw LastError("Process32FirstW");
            do {
                rows.Add(new Row { Pid = entry.Pid, Name = entry.Name, ParentPid = entry.ParentPid });
            } while (Process32NextW(snapshot, ref entry));
            if (Marshal.GetLastWin32Error() != NoMoreFiles) throw LastError("Process32NextW");
            return rows.ToArray();
        } finally { CloseHandle(snapshot); }
    }

    public static Row[] SystemProcesses() {
        IntPtr library = NativeLibrary.Load("ntdll.dll");
        try {
            var query = Marshal.GetDelegateForFunctionPointer<QuerySystemInformation>(NativeLibrary.GetExport(library, "NtQuerySystemInformation"));
            for (int capacity = 256 * 1024; capacity <= BufferLimit;) {
                IntPtr buffer = Marshal.AllocHGlobal(capacity);
                try {
                    int returned;
                    int status = query(SystemProcessInformation, buffer, capacity, out returned);
                    if (status == 0 && returned > 0 && returned <= capacity) return ParseSystemRows(buffer, returned);
                    if (status != LengthMismatch)
                        throw new InvalidOperationException("SystemProcessInformation returned status 0x" + status.ToString("x8") + " and length " + returned);
                    capacity = Math.Max(capacity * 2, returned);
                } finally { Marshal.FreeHGlobal(buffer); }
            }
            throw new InvalidOperationException("SystemProcessInformation exceeded its buffer limit");
        } finally { NativeLibrary.Free(library); }
    }

    private static Row[] ParseSystemRows(IntPtr buffer, int bytes) {
        // The 64-bit prefix includes ImageName at 56, PID at 80, parent PID at 88 and session at 100.
        // CreateTime at 32 is in a reserved region in the public layout. Check it against our own
        // handle-based start time before trusting this diagnostic's output.
        var rows = new List<Row>();
        for (int offset = 0; ;) {
            if (bytes - offset < 104) throw new InvalidOperationException("Truncated system process row");
            IntPtr entry = IntPtr.Add(buffer, offset);
            int next = Marshal.ReadInt32(entry);
            if (next != 0 && (next < 104 || next >= bytes - offset || next % 8 != 0))
                throw new InvalidOperationException("Invalid system process row offset");
            int length = unchecked((ushort)Marshal.ReadInt16(entry, 56));
            long name = Marshal.ReadInt64(entry, 64);
            if (length % 2 != 0 || (length != 0 &&
                (name < buffer.ToInt64() || name - buffer.ToInt64() > bytes - length)))
                throw new InvalidOperationException("Invalid system process image name");
            long birth = Marshal.ReadInt64(entry, 32);
            rows.Add(new Row {
                Pid = checked((uint)Marshal.ReadInt64(entry, 80)),
                ParentPid = checked((uint)Marshal.ReadInt64(entry, 88)),
                Name = length == 0 ? null : Marshal.PtrToStringUni(new IntPtr(name), length / 2),
                Session = unchecked((uint)Marshal.ReadInt32(entry, 100)),
                Birth = birth > 0 ? (long?)birth : null,
            });
            if (next == 0) break;
            offset += next;
        }
        using (var self = Process.GetCurrentProcess()) {
            var row = rows.SingleOrDefault(r => r.Pid == self.Id);
            if (row == null || row.Birth != self.StartTime.ToUniversalTime().ToFileTimeUtc() || row.Session != self.SessionId)
                throw new InvalidOperationException("SystemProcessInformation identity does not match the caller");
        }
        return rows.ToArray();
    }

    private static string Token(long? birth) {
        return birth?.ToString(CultureInfo.InvariantCulture);
    }

    public static object Report(string source, Row[] rows) {
        var byPid = rows.ToDictionary(row => row.Pid);
        var failures = new List<object>();
        foreach (var row in rows) {
            IntPtr handle = OpenProcess(QueryLimitedInformation, false, row.Pid);
            if (handle != IntPtr.Zero) { CloseHandle(handle); continue; }
            int error = Marshal.GetLastWin32Error();
            uint session;
            uint? observedSession = row.Session;
            if (!observedSession.HasValue && ProcessIdToSessionId(row.Pid, out session)) observedSession = session;
            Row parent = null;
            // PID zero is the Idle entry, not evidence that a recorded parent exists.
            if (row.ParentPid != 0) byPid.TryGetValue(row.ParentPid, out parent);
            failures.Add(new {
                row.Pid, row.Name, row.ParentPid, Session = observedSession, CreateTime = Token(row.Birth),
                ParentPidMultipleOfFour = row.ParentPid % 4 == 0,
                OpenError = error, ParentPidPresentAtSnapshot = parent != null,
                ParentName = parent?.Name, ParentCreateTime = Token(parent?.Birth),
                OlderThanParent = row.Birth.HasValue && parent?.Birth != null ? (bool?)(row.Birth.Value < parent.Birth.Value) : null,
            });
        }
        return new { Source = source, ProcessCount = rows.Length, UnopenableCount = failures.Count, Rows = failures.ToArray() };
    }
}
'@

function Write-CensusPass($pass, [bool]$requireDebugOff) {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    try {
        $principal = [Security.Principal.WindowsPrincipal]::new($identity)
        $debug = [StopProcessCensus]::DebugPrivilege($identity.Token)
        if ($requireDebugOff -and $debug -eq 'enabled') { throw 'SeDebugPrivilege was enabled before the second census' }
        [ordered]@{
            Source = 'caller-token'
            Pass = $pass
            AdministratorsGroupEnabled = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
            SeDebugPrivilege = $debug
        } | ConvertTo-Json -Compress

        $toolhelp = [StopProcessCensus]::Report('Toolhelp', [StopProcessCensus]::Toolhelp())
        $system = [StopProcessCensus]::Report('SystemProcessInformation', [StopProcessCensus]::SystemProcesses())
        if ([StopProcessCensus]::DebugPrivilege($identity.Token) -ne $debug) { throw 'SeDebugPrivilege changed during the census' }
        foreach ($report in @($toolhelp, $system)) {
            $report | Add-Member -NotePropertyName Pass -NotePropertyValue $pass -PassThru | ConvertTo-Json -Depth 5 -Compress
        }
    } finally { $identity.Dispose() }
}

if ($RunSmoke) {
    [StopProcessCensus]::DisableDebugPrivilege()
    node --import tsx (Join-Path $PSScriptRoot 'windows-stop-stale-parent.smoke.mjs')
    exit $LASTEXITCODE
}

if ($ProbePid) {
    [StopProcessCensus]::DisableDebugPrivilege()
    $probeState = [StopProcessCensus]::ProcessDebugPrivilege($PID)
    $callerState = [StopProcessCensus]::ProcessDebugPrivilege($ProbePid)
    if ($probeState -eq 'enabled' -or $callerState -eq 'enabled') { throw 'The smoke and census must both have debug privilege off' }
    $report = [StopProcessCensus]::Report('SystemProcessInformation', [StopProcessCensus]::SystemProcesses())
    if ([StopProcessCensus]::ProcessDebugPrivilege($PID) -ne $probeState -or
        [StopProcessCensus]::ProcessDebugPrivilege($ProbePid) -ne $callerState) { throw 'SeDebugPrivilege changed during the smoke census' }
    @{ ProbeDebugPrivilege = $probeState; CallerDebugPrivilege = $callerState; Census = $report } | ConvertTo-Json -Depth 6 -Compress
    return
}

Write-CensusPass 'ambient' $false
# The command runs in a dedicated PowerShell process. Only this process loses the privilege.
[StopProcessCensus]::DisableDebugPrivilege()
Write-CensusPass 'debug-off' $true
