# Fixed install-finalization recovery, never a general unlock operation.
param([Parameter(Mandatory=$true)][string]$ExpectedId,[Parameter(Mandatory=$true)][string]$ExpectedUuid,[switch]$Repair)
$ErrorActionPreference='Stop'
function Get-AgentOSLogonDecision($State) {
    if($State.setupActive) { return 'setup-active' }
    if($State.consoleUser -or $State.explorerCount -gt 0) { return 'session-preserved' }
    if($State.settingsValid -and -not $State.pending) { return 'configured' }
    if($State.attempted -and -not $State.pending) { return 'recovery-already-attempted' }
    if(-not $State.secretPresent) { return 'logon-secret-missing' }
    return 'restore-first-logon'
}
function Write-AgentOSLogonRecoveryState($Marker,$Value) {
    $temporary=$Marker+'.pending'
    [IO.File]::WriteAllText($temporary,($Value|ConvertTo-Json -Compress),[Text.UTF8Encoding]::new($false))
    Move-Item -LiteralPath $temporary -Destination $Marker -Force
}
function Start-AgentOSFirstLogonRestart {
    & "$env:WINDIR\System32\shutdown.exe" /r /t 10 /d p:2:4 | Out-Null
    # A shutdown initiated elsewhere is not proof of our scheduled restart.
    if($LASTEXITCODE -ne 0) { throw 'First-logon restart was not scheduled' }
}
function Invoke-AgentOSFirstLogonRecovery($Marker,$Boot,$Id,$Uuid,$Key) {
    $receipt=@{id=$Id;uuid=$Uuid;boot=$Boot;phase='pending';at=[DateTime]::UtcNow.ToString('o')}
    Write-AgentOSLogonRecoveryState $Marker $receipt
    Set-ItemProperty -LiteralPath $Key -Name DefaultUserName -Value 'agentos-lab'
    Set-ItemProperty -LiteralPath $Key -Name DefaultDomainName -Value $env:COMPUTERNAME
    Set-ItemProperty -LiteralPath $Key -Name AutoAdminLogon -Value '1'
    Remove-ItemProperty -LiteralPath $Key -Name DefaultPassword -ErrorAction SilentlyContinue
    Remove-ItemProperty -LiteralPath $Key -Name AutoLogonCount -ErrorAction SilentlyContinue
    Start-AgentOSFirstLogonRestart
    $receipt.phase='scheduled'
    Write-AgentOSLogonRecoveryState $Marker $receipt
}
$root=Join-Path $env:ProgramData 'AgentOS'
$owner=Get-Content -LiteralPath (Join-Path $root 'bootstrap-owner.json') -Raw|ConvertFrom-Json
$ready=Get-Content -LiteralPath (Join-Path $root 'ready.json') -Raw|ConvertFrom-Json
$uuid=(Get-CimInstance Win32_ComputerSystemProduct).UUID
$identity=[Security.Principal.WindowsIdentity]::GetCurrent()
if($uuid -ne $ExpectedUuid -or $owner.id -ne $ExpectedId -or $owner.uuid -ne $ExpectedUuid -or $ready.id -ne $ExpectedId -or $ready.uuid -ne $ExpectedUuid -or -not $ready.setupComplete -or -not $ready.credentialsCleaned -or $ready.user -ne 'agentos-lab') { throw 'Automatic Guest identity mismatch' }
if($env:USERNAME -ne 'agentos-recovery' -or -not ([Security.Principal.WindowsPrincipal]$identity).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Recovery administrator required' }
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public class AgentOSLogonPresence {
 [StructLayout(LayoutKind.Sequential)] struct US { public ushort Length,MaximumLength; public IntPtr Buffer; }
 [StructLayout(LayoutKind.Sequential)] struct OA { public uint Length; public IntPtr Root,Object; public uint Attributes; public IntPtr SD,SQ; }
 [DllImport("advapi32.dll")] static extern uint LsaOpenPolicy(IntPtr system,ref OA attrs,uint access,out IntPtr handle);
 [DllImport("advapi32.dll")] static extern uint LsaRetrievePrivateData(IntPtr handle,ref US name,out IntPtr data);
 [DllImport("advapi32.dll")] static extern uint LsaFreeMemory(IntPtr data);
 [DllImport("advapi32.dll")] static extern uint LsaClose(IntPtr handle);
 public static bool Present() {
  OA a=new OA();a.Length=(uint)Marshal.SizeOf(a);IntPtr h;
  if(LsaOpenPolicy(IntPtr.Zero,ref a,4,out h)!=0)throw new InvalidOperationException("Cannot inspect own auto-logon state");
  string key="DefaultPassword";US n=new US {Length=(ushort)(key.Length*2),MaximumLength=(ushort)((key.Length+1)*2),Buffer=Marshal.StringToHGlobalUni(key)};IntPtr data=IntPtr.Zero;
  try {
   uint result=LsaRetrievePrivateData(h,ref n,out data);if(result==0xc0000034)return false;
   if(result!=0)throw new InvalidOperationException("Cannot inspect own auto-logon state");
   US value=(US)Marshal.PtrToStructure(data,typeof(US));bool present=value.Length>0;
   // Return only presence, never the value; erase native output before freeing.
   for(int i=0;i<value.Length;i++)Marshal.WriteByte(value.Buffer,i,0);
   return present;
  } finally {if(data!=IntPtr.Zero)LsaFreeMemory(data);Marshal.FreeHGlobal(n.Buffer);LsaClose(h);}
 }
}
'@
$key='HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon'
$w=Get-ItemProperty -LiteralPath $key
$setup=Get-ItemProperty -LiteralPath 'HKLM:\SYSTEM\Setup'
$marker=Join-Path $root 'first-logon-recovery.json'
$lock=$null
try {
if($Repair) { $lock=[IO.File]::Open(($marker+'.lock'),[IO.FileMode]::OpenOrCreate,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None) }
$boot=(Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToUniversalTime().Ticks.ToString()
$attempt=$null
if(Test-Path -LiteralPath $marker) {
    $attempt=Get-Content -LiteralPath $marker -Raw|ConvertFrom-Json
    if($attempt.id -ne $ExpectedId -or $attempt.uuid -ne $ExpectedUuid -or $attempt.phase -notin @('pending','scheduled')) { throw 'First-logon recovery state mismatch' }
}
$state=@{setupActive=($setup.SystemSetupInProgress -ne 0 -or $setup.OOBEInProgress -eq 1);consoleUser=(Get-CimInstance Win32_ComputerSystem).UserName;explorerCount=@(Get-Process explorer -ErrorAction SilentlyContinue).Count;settingsValid=($w.AutoAdminLogon -eq '1' -and $w.DefaultUserName -eq 'agentos-lab' -and $w.DefaultDomainName -eq $env:COMPUTERNAME);attempted=($null -ne $attempt);pending=($attempt.phase -eq 'pending' -and $attempt.boot -eq $boot);secretPresent=[AgentOSLogonPresence]::Present()}
$decision=Get-AgentOSLogonDecision $state
if($Repair -and $decision -eq 'restore-first-logon') {
    Invoke-AgentOSFirstLogonRecovery $marker $boot $ExpectedId $ExpectedUuid $key
    $decision='restart-scheduled'
}
@{protocol='agentos-first-logon-v1';id=$ExpectedId;uuid=$ExpectedUuid;decision=$decision;state=$state}|ConvertTo-Json -Depth 4 -Compress
} finally { if($lock) { $lock.Dispose() } }
