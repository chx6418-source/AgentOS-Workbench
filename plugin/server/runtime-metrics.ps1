# Read-only native QEMU metrics. No command string is executed and no process is changed.
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Convert-AgentOsCommandLine {
    param([Parameter(Mandatory=$true)][string]$CommandLine)
    if (-not ('AgentOsRuntimeNativeArgs' -as [type])) {
        Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class AgentOsRuntimeNativeArgs {
    [DllImport("shell32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
    private static extern IntPtr CommandLineToArgvW(string command, out int count);
    [DllImport("kernel32.dll")]
    private static extern IntPtr LocalFree(IntPtr pointer);
    public static string[] Parse(string command) {
        int count;
        IntPtr pointer = CommandLineToArgvW(command, out count);
        if (pointer == IntPtr.Zero) throw new InvalidOperationException("argv unavailable");
        try {
            string[] result = new string[count];
            for (int i = 0; i < count; i++) result[i] = Marshal.PtrToStringUni(Marshal.ReadIntPtr(pointer, i * IntPtr.Size));
            return result;
        } finally { LocalFree(pointer); }
    }
}
'@
    }
    [AgentOsRuntimeNativeArgs]::Parse($CommandLine)
}

function Get-AgentOsArgument {
    param([string[]]$Arguments, [string]$Name)
    $indexes = @(for ($index = 0; $index -lt $Arguments.Count; $index++) {
        if ($Arguments[$index] -ceq $Name) { $index }
    })
    if ($indexes.Count -ne 1 -or $indexes[0] + 1 -ge $Arguments.Count) { throw 'RUNTIME_IDENTITY_UNAVAILABLE' }
    $Arguments[$indexes[0] + 1]
}

function Get-AgentOsProcessQuery {
    param([int]$ProcessIdValue)
    $record = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $ProcessIdValue" -ErrorAction Stop
    if ($null -eq $record) { return $null }
    [pscustomobject]@{
        ProcessId = $record.ProcessId
        ExecutablePath = $record.ExecutablePath
        CommandLine = $record.CommandLine
        CreationTimeUtc = ([DateTime]$record.CreationDate).ToUniversalTime()
    }
}

function Get-AgentOsProcessStatistics {
    param([int]$ProcessIdValue)
    $processObject = Get-Process -Id $ProcessIdValue -ErrorAction SilentlyContinue
    if ($null -eq $processObject) { return $null }
    try {
        if ($processObject.HasExited) { return $null }
        [pscustomobject]@{
            Id = $processObject.Id
            ProcessName = $processObject.ProcessName
            StartTimeUtc = $processObject.StartTime.ToUniversalTime()
            CpuTimeMs = $processObject.TotalProcessorTime.TotalMilliseconds
            WorkingSetBytes = $processObject.WorkingSet64
        }
    } finally { $processObject.Dispose() }
}

function Get-AgentOsNativeSample {
    param(
        [Parameter(Mandatory=$true)]$Request,
        [scriptblock]$QueryProcess = { param($ProcessIdValue) Get-AgentOsProcessQuery -ProcessIdValue $ProcessIdValue },
        [scriptblock]$ReadProcess = { param($ProcessIdValue) Get-AgentOsProcessStatistics -ProcessIdValue $ProcessIdValue }
    )
    if ($null -eq $Request -or $null -eq $Request.PSObject.Properties['id'] -or $null -eq $Request.PSObject.Properties['pid']) { throw 'RUNTIME_CONFIG_INVALID' }
    if (@($Request.PSObject.Properties.Name | Where-Object { $_ -notin @('id','pid') }).Count -gt 0) { throw 'RUNTIME_CONFIG_INVALID' }
    $vmId = $Request.id
    $processIdValue = $Request.pid
    if ($vmId -isnot [string] -or $vmId -cnotmatch '^[a-z0-9][a-z0-9._-]{1,63}$' -or ($processIdValue -isnot [int] -and $processIdValue -isnot [long]) -or $processIdValue -le 0 -or $processIdValue -gt [int]::MaxValue) { throw 'RUNTIME_CONFIG_INVALID' }
    $record = & $QueryProcess $processIdValue
    if ($null -eq $record) { return [pscustomobject]@{state='stopped';reason='PROCESS_EXITED'} }
    if ($record.ProcessId -ne $processIdValue -or [string]::IsNullOrEmpty($record.ExecutablePath) -or [string]::IsNullOrEmpty($record.CommandLine)) { throw 'RUNTIME_IDENTITY_UNAVAILABLE' }
    $executableName = [IO.Path]::GetFileName($record.ExecutablePath)
    if ($executableName -notmatch '^qemu-system-[a-z0-9_+-]+\.exe$') { throw 'RUNTIME_IDENTITY_UNAVAILABLE' }
    $arguments = @(Convert-AgentOsCommandLine -CommandLine $record.CommandLine)
    if ($arguments.Count -lt 3 -or [IO.Path]::GetFileName($arguments[0]) -ine $executableName -or (Get-AgentOsArgument -Arguments $arguments -Name '-name') -cne "agentos-$vmId") { throw 'RUNTIME_IDENTITY_UNAVAILABLE' }
    $allocated = (Get-AgentOsArgument -Arguments $arguments -Name '-smp').Split(',')[0]
    $configured = Get-AgentOsArgument -Arguments $arguments -Name '-m'
    if ($allocated -cnotmatch '^[1-9][0-9]*$' -or $configured -cnotmatch '^[1-9][0-9]*$') { throw 'RUNTIME_SAMPLE_UNAVAILABLE' }
    $first = & $ReadProcess $processIdValue
    if ($null -eq $first) { return [pscustomobject]@{state='stopped';reason='PROCESS_EXITED'} }
    $created = ([DateTime]$record.CreationTimeUtc).ToUniversalTime().Ticks
    $started = ([DateTime]$first.StartTimeUtc).ToUniversalTime().Ticks
    # CIM timestamps have microsecond resolution; Process.StartTime can be finer.
    if ($first.Id -ne $processIdValue -or [Math]::Abs($created - $started) -gt 10000) { return [pscustomobject]@{state='stopped';reason='PROCESS_IDENTITY_CHANGED'} }
    if ($first.ProcessName -ine [IO.Path]::GetFileNameWithoutExtension($executableName)) { throw 'RUNTIME_IDENTITY_UNAVAILABLE' }
    $current = & $ReadProcess $processIdValue
    if ($null -eq $current) { return [pscustomobject]@{state='stopped';reason='PROCESS_EXITED'} }
    if ($current.Id -ne $processIdValue -or ([DateTime]$current.StartTimeUtc).ToUniversalTime().Ticks -ne $started -or $current.ProcessName -ine $first.ProcessName) { return [pscustomobject]@{state='stopped';reason='PROCESS_IDENTITY_CHANGED'} }
    if ($null -eq $current.CpuTimeMs -or $null -eq $current.WorkingSetBytes) { throw 'RUNTIME_SAMPLE_UNAVAILABLE' }
    $cpu = [double]$current.CpuTimeMs
    $resident = [long]$current.WorkingSetBytes
    if ([double]::IsNaN($cpu) -or [double]::IsInfinity($cpu) -or $cpu -lt 0 -or $resident -lt 0) { throw 'RUNTIME_SAMPLE_UNAVAILABLE' }
    $hasher = [Security.Cryptography.SHA256]::Create()
    try { $identity = ([BitConverter]::ToString($hasher.ComputeHash([Text.Encoding]::UTF8.GetBytes("$processIdValue|$started")))).Replace('-','').ToLowerInvariant() }
    finally { $hasher.Dispose() }
    [pscustomobject]@{
        state = 'running'
        guestState = $null
        processKey = $identity
        cpuTimeMs = $cpu
        monotonicMs = [Diagnostics.Stopwatch]::GetTimestamp() * 1000.0 / [Diagnostics.Stopwatch]::Frequency
        hostResidentBytes = $resident
        allocatedCpus = [int]$allocated
        configuredMb = [int]$configured
    }
}

if ($MyInvocation.InvocationName -ne '.') {
    try {
        $json = [Console]::In.ReadToEnd()
        if ($json.Length -gt 8192) { throw 'RUNTIME_CONFIG_INVALID' }
        $request = ConvertFrom-Json -InputObject $json
        $result = Get-AgentOsNativeSample -Request $request
        [Console]::Out.WriteLine((@{ok=$true;result=$result} | ConvertTo-Json -Depth 6 -Compress))
    } catch {
        $code = if ($_.Exception.Message -in @('RUNTIME_CONFIG_INVALID','RUNTIME_IDENTITY_UNAVAILABLE','RUNTIME_SAMPLE_UNAVAILABLE')) { $_.Exception.Message } else { 'RUNTIME_SAMPLE_UNAVAILABLE' }
        [Console]::Out.WriteLine((@{ok=$false;code=$code} | ConvertTo-Json -Compress))
        exit 1
    }
}
