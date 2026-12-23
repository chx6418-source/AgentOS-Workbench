# ASCII source is intentional: Windows PowerShell 5.1 reads it without a BOM.
# Windows CPU Sets are a soft, non-exclusive process scheduling preference.
param(
  [ValidateSet('detect','apply')][string]$Action = 'detect',
  [int]$TargetPid = 0,
  [string]$ExpectedName = '',
  [string]$ExpectedExecutable = '',
  [string]$CpuSetIds = '',
  [int]$ExpectedEfficiencyClass = -1,
  [ValidateSet('performance','efficiency')][string]$Preference = 'performance',
  [int]$MinimumLogicalProcessors = 1
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)

try {
  Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

public sealed class AgentOsCpuSet {
    public uint id;
    public ushort group;
    public byte logicalProcessorIndex;
    public byte coreIndex;
    public byte efficiencyClass;
    public bool parked;
    public bool allocated;
    public bool allocatedToTargetProcess;
}

public static class AgentOsCpuSets {
    [DllImport("kernel32.dll", SetLastError=true)]
    private static extern bool GetSystemCpuSetInformation(IntPtr information, uint size, out uint returned, IntPtr process, uint flags);
    [DllImport("kernel32.dll", SetLastError=true)]
    public static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll", SetLastError=true)]
    public static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", SetLastError=true)]
    private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    private static extern bool QueryFullProcessImageName(IntPtr handle, uint flags, StringBuilder image, ref uint size);
    [DllImport("kernel32.dll", SetLastError=true)]
    private static extern bool SetProcessDefaultCpuSets(IntPtr process, [In] uint[] ids, uint count);
    [DllImport("kernel32.dll", SetLastError=true)]
    private static extern bool GetProcessDefaultCpuSets(IntPtr process, [Out] uint[] ids, uint count, out uint required);
    [DllImport("shell32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    private static extern IntPtr CommandLineToArgvW(string command, out int count);
    [DllImport("kernel32.dll")]
    private static extern IntPtr LocalFree(IntPtr memory);

    public static AgentOsCpuSet[] Read(IntPtr process) {
        uint required;
        bool ok = GetSystemCpuSetInformation(IntPtr.Zero, 0, out required, process, 0);
        if (!ok && Marshal.GetLastWin32Error() != 122) throw new Win32Exception(Marshal.GetLastWin32Error());
        if (required == 0 || required > 8 * 1024 * 1024) throw new InvalidOperationException("CPU_POLICY_TOPOLOGY_UNAVAILABLE");
        // Processor topology can change between size and data queries.
        for (int attempt = 0; attempt < 3; attempt++) {
            uint capacity = required;
            IntPtr buffer = Marshal.AllocHGlobal(checked((int)capacity));
            try {
                if (!GetSystemCpuSetInformation(buffer, capacity, out required, process, 0)) {
                    int error = Marshal.GetLastWin32Error();
                    if (error == 122 && required > capacity && required <= 8 * 1024 * 1024) continue;
                    throw new Win32Exception(error);
                }
                if (required > capacity) throw new InvalidOperationException("CPU_POLICY_TOPOLOGY_INVALID");
                var result = new List<AgentOsCpuSet>();
                int offset = 0;
                while (offset < required) {
                    if (required - offset < 8) throw new InvalidOperationException("CPU_POLICY_TOPOLOGY_INVALID");
                    IntPtr item = IntPtr.Add(buffer, offset);
                    int size = Marshal.ReadInt32(item, 0);
                    if (size < 8 || size > required - offset) throw new InvalidOperationException("CPU_POLICY_TOPOLOGY_INVALID");
                    if (Marshal.ReadInt32(item, 4) == 0) {
                        if (size < 32) throw new InvalidOperationException("CPU_POLICY_TOPOLOGY_INVALID");
                        byte flags = Marshal.ReadByte(item, 19);
                        result.Add(new AgentOsCpuSet {
                            id = unchecked((uint)Marshal.ReadInt32(item, 8)),
                            group = unchecked((ushort)Marshal.ReadInt16(item, 12)),
                            logicalProcessorIndex = Marshal.ReadByte(item, 14),
                            coreIndex = Marshal.ReadByte(item, 15),
                            efficiencyClass = Marshal.ReadByte(item, 18),
                            parked = (flags & 1) != 0,
                            allocated = (flags & 2) != 0,
                            allocatedToTargetProcess = (flags & 4) != 0
                        });
                    }
                    offset += size;
                }
                if (result.Count == 0) throw new InvalidOperationException("CPU_POLICY_TOPOLOGY_UNAVAILABLE");
                return result.ToArray();
            } finally { Marshal.FreeHGlobal(buffer); }
        }
        throw new InvalidOperationException("CPU_POLICY_TOPOLOGY_CHANGED");
    }

    public static void AssertAlive(IntPtr process) {
        if (WaitForSingleObject(process, 0) != 258) throw new InvalidOperationException("CPU_POLICY_TARGET_EXITED");
    }

    public static void AssertImage(IntPtr process, string expected) {
        var image = new StringBuilder(32768);
        uint capacity = (uint)image.Capacity;
        if (!QueryFullProcessImageName(process, 0, image, ref capacity)) throw new Win32Exception(Marshal.GetLastWin32Error());
        if (!String.Equals(Path.GetFullPath(image.ToString()), Path.GetFullPath(expected), StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("CPU_POLICY_TARGET_MISMATCH");
    }

    public static void AssertName(string command, string expected) {
        if (String.IsNullOrWhiteSpace(command)) throw new InvalidOperationException("CPU_POLICY_TARGET_MISMATCH");
        int count;
        IntPtr parsed = CommandLineToArgvW(command, out count);
        if (parsed == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
        try {
            int matches = 0;
            for (int i = 1; i < count; i++) {
                string arg = Marshal.PtrToStringUni(Marshal.ReadIntPtr(parsed, i * IntPtr.Size));
                if (arg != "-name") continue;
                matches++;
                if (i + 1 >= count || Marshal.PtrToStringUni(Marshal.ReadIntPtr(parsed, (i + 1) * IntPtr.Size)) != expected)
                    throw new InvalidOperationException("CPU_POLICY_TARGET_MISMATCH");
            }
            if (matches != 1) throw new InvalidOperationException("CPU_POLICY_TARGET_MISMATCH");
        } finally { LocalFree(parsed); }
    }

    public static uint[] ApplyAndRead(IntPtr process, uint[] ids) {
        AssertAlive(process);
        if (!SetProcessDefaultCpuSets(process, ids, (uint)ids.Length)) throw new Win32Exception(Marshal.GetLastWin32Error());
        uint required;
        bool ok = GetProcessDefaultCpuSets(process, null, 0, out required);
        if (!ok && Marshal.GetLastWin32Error() != 122) throw new Win32Exception(Marshal.GetLastWin32Error());
        if (required == 0 || required > 65536) throw new InvalidOperationException("CPU_POLICY_READBACK_MISMATCH");
        var actual = new uint[required];
        if (!GetProcessDefaultCpuSets(process, actual, required, out required)) throw new Win32Exception(Marshal.GetLastWin32Error());
        if (required != ids.Length) throw new InvalidOperationException("CPU_POLICY_READBACK_MISMATCH");
        Array.Resize(ref actual, checked((int)required));
        Array.Sort(actual);
        var expected = (uint[])ids.Clone();
        Array.Sort(expected);
        for (int i = 0; i < actual.Length; i++) if (actual[i] != expected[i]) throw new InvalidOperationException("CPU_POLICY_READBACK_MISMATCH");
        AssertAlive(process);
        return actual;
    }
}
'@
  if ($Action -eq 'detect') {
    @{ cpuSets = @([AgentOsCpuSets]::Read([IntPtr]::Zero)) } | ConvertTo-Json -Depth 5 -Compress
    exit 0
  }
  if ($TargetPid -le 0 -or $ExpectedName -cnotmatch '^agentos-[a-z0-9][a-z0-9._-]{1,63}$' -or
      -not [IO.Path]::IsPathRooted($ExpectedExecutable) -or
      [IO.Path]::GetFileName($ExpectedExecutable) -notmatch '^qemu-system-[a-z0-9_-]+\.exe$' -or
      $CpuSetIds -notmatch '^\d+(,\d+)*$' -or $ExpectedEfficiencyClass -lt 0 -or $ExpectedEfficiencyClass -gt 255 -or
      $MinimumLogicalProcessors -lt 1 -or $MinimumLogicalProcessors -gt 32) { throw 'CPU_POLICY_TARGET_INVALID' }
  [uint32[]]$selected = @($CpuSetIds.Split(',') | ForEach-Object { [uint32]::Parse($_) })
  if ($selected.Count -lt $MinimumLogicalProcessors -or $selected.Count -gt 65536 -or @($selected | Sort-Object -Unique).Count -ne $selected.Count) { throw 'CPU_POLICY_TARGET_INVALID' }
  # QUERY_LIMITED_INFORMATION | SET_LIMITED_INFORMATION | SYNCHRONIZE.
  # Hold one handle for the entire identity-check/apply/readback sequence.
  $processHandle = [AgentOsCpuSets]::OpenProcess(0x101200, $false, [uint32]$TargetPid)
  if ($processHandle -eq [IntPtr]::Zero) { throw 'CPU_POLICY_TARGET_INACCESSIBLE' }
  try {
    [AgentOsCpuSets]::AssertAlive($processHandle)
    [AgentOsCpuSets]::AssertImage($processHandle, $ExpectedExecutable)
    $record = Get-CimInstance Win32_Process -Filter "ProcessId = $TargetPid" -ErrorAction Stop
    if ($null -eq $record -or [int]$record.ProcessId -ne $TargetPid) { throw 'CPU_POLICY_TARGET_MISMATCH' }
    [AgentOsCpuSets]::AssertName([string]$record.CommandLine, $ExpectedName)
    [AgentOsCpuSets]::AssertAlive($processHandle)
    $current = @([AgentOsCpuSets]::Read($processHandle))
    $classes = @($current.efficiencyClass | Sort-Object -Unique)
    if ($classes.Count -lt 2) { throw 'CPU_POLICY_TOPOLOGY_CHANGED' }
    $expectedClass = if ($Preference -eq 'performance') { $classes[-1] } else { $classes[0] }
    if ($expectedClass -ne $ExpectedEfficiencyClass) { throw 'CPU_POLICY_TOPOLOGY_CHANGED' }
    $eligible = @($current | Where-Object { $_.efficiencyClass -eq $ExpectedEfficiencyClass -and (-not $_.allocated -or $_.allocatedToTargetProcess) })
    foreach ($selectedId in $selected) {
      if (@($eligible | Where-Object { $_.id -eq $selectedId }).Count -ne 1) { throw 'CPU_POLICY_TOPOLOGY_CHANGED' }
    }
    $actual = @([AgentOsCpuSets]::ApplyAndRead($processHandle, $selected))
    @{ applied = $true; pid = $TargetPid; cpuSetIds = $actual; exclusive = $false } | ConvertTo-Json -Depth 5 -Compress
  } finally { [void][AgentOsCpuSets]::CloseHandle($processHandle) }
} catch {
  # Do not echo the command line or executable path in a shared service error.
  [Console]::Error.WriteLine('CPU_POLICY_FAILED: ' + $_.Exception.GetBaseException().Message)
  exit 1
}
