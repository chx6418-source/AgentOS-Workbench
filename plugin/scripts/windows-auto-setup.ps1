# Fixed SYSTEM bootstrap for a newly-created, UUID-bound QEMU Windows Guest.
# No host execution, interactive prompts, password logging, UAC or TPM bypass.
param([string]$MediaRoot,[Parameter(Mandatory=$true)][string]$ExpectedUuid,[switch]$Finalize)
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
$root=Join-Path $env:ProgramData 'AgentOS'
$private=Join-Path $root 'Provisioning'
$machine=Get-CimInstance Win32_ComputerSystem
$uuid=(Get-CimInstance Win32_ComputerSystemProduct).UUID.ToLowerInvariant()
if($machine.Manufacturer -notmatch 'QEMU|Red Hat' -or $machine.Model -notmatch 'Standard PC|QEMU' -or $uuid -ne $ExpectedUuid.ToLowerInvariant()) { throw 'Refusing: Guest UUID does not match this installation' }
if([Security.Principal.WindowsIdentity]::GetCurrent().User.Value -ne 'S-1-5-18') { throw 'Only Windows Setup SYSTEM may initialize this Guest' }
function Protect-Path([string]$File,[string]$UserSid='', [string]$Rights='ReadAndExecute') {
    $item=Get-Item -LiteralPath $File
    if($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Linked setup path refused' }
    $acl=if($item.PSIsContainer){[Security.AccessControl.DirectorySecurity]::new()}else{[Security.AccessControl.FileSecurity]::new()}
    $acl.SetAccessRuleProtection($true,$false)
    $acl.SetOwner([Security.Principal.SecurityIdentifier]::new('S-1-5-32-544'))
    foreach($sid in @('S-1-5-18','S-1-5-32-544')) {
        $inherit=if($item.PSIsContainer){'ContainerInherit,ObjectInherit'}else{'None'}
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($sid),'FullControl',$inherit,'None','Allow'))
    }
    if($UserSid) { $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($UserSid),$Rights,'Allow')) }
    Set-Acl -LiteralPath $File -AclObject $acl
}
function Write-Json([string]$File,$Value) { [IO.File]::WriteAllText($File,($Value | ConvertTo-Json -Depth 5),[Text.UTF8Encoding]::new($false)) }
function Write-SerialStage([string]$Json) {
    $port=$null
    try {
        $port=[IO.Ports.SerialPort]::new('COM1',115200,'None',8,'One')
        $port.WriteTimeout=1000;$port.Open();$port.WriteLine('AGENTOS_SETUP_V1 '+$Json)
    } catch { <# Serial diagnostics are optional, never a prerequisite. #> }
    finally { if($port){$port.Dispose()} }
}
function Write-Stage([string]$Stage,[Nullable[int]]$NativeExit=$null,[Nullable[int]]$ErrorCode=$null) {
    # Fixed, nonsecret progress only: also works before SSH or a desktop exists.
    $allowed=@('initialize','accounts','desktop-acl','driver-before','driver-after','lsa-before','lsa-after','dpapi-after','desktop-task-before','desktop-task-after','finalize-task-before','finalize-task-after','waiting-for-desktop','installing-openssh','connection-configured','ready','failed','retry-pending')
    if($Stage -notin $allowed) { throw 'Invalid setup stage' }
    $value=@{protocol='agentos-setup-v1';id=$plan.id;uuid=$uuid;stage=$Stage;at=[DateTime]::UtcNow.ToString('o')}
    if($null -ne $NativeExit) { $value.nativeExit=[int]$NativeExit }
    if($null -ne $ErrorCode) { $value.errorCode=[int]$ErrorCode;$value.failedStage=$script:setupStage }
    try {
        $statusPath=Join-Path $root 'setup-status.json'
        Write-Json $statusPath $value
        if($lab -and $lab.SID) { Protect-Path $statusPath $lab.SID.Value }
    } catch { <# Preserve the original setup result if diagnostics cannot be written. #> }
    Write-SerialStage ($value | ConvertTo-Json -Compress)
    if($Stage -notin @('failed','retry-pending')) { $script:setupStage=$Stage }
}
if(-not $Finalize) {
    $plan=Get-Content -LiteralPath (Join-Path $MediaRoot 'PLAN.JSON') -Raw | ConvertFrom-Json
    if($plan.uuid -ne $uuid -or $plan.user -ne 'agentos-lab' -or $plan.recoveryUser -ne 'agentos-recovery' -or $plan.id -notmatch '^[a-z0-9][a-z0-9._-]{1,63}$') { throw 'Invalid Guest plan' }
    if(Test-Path -LiteralPath $root) {
        $owner=Get-Content -LiteralPath (Join-Path $root 'bootstrap-owner.json') -Raw | ConvertFrom-Json
        if($owner.id -ne $plan.id -or $owner.uuid -ne $uuid) { throw 'Existing AgentOS Guest installation is preserved' }
        if(Test-Path -LiteralPath (Join-Path $root 'ready.json')) { exit 0 }
    } else {
        New-Item -ItemType Directory -Path $private -Force | Out-Null
        Protect-Path $root
        Protect-Path $private
        Write-Json (Join-Path $root 'bootstrap-owner.json') @{id=$plan.id;uuid=$uuid}
    }
    foreach($name in @('PLAN.JSON','SECRETS.JSON','SETUP.PS1','SESSION.PS1','SESSION.CS','SSH.PS1','OPENSSH.MSI','CLIENT.PUB','HOSTKEY','HOST.PUB','QXLDOD.INF','QXLDOD.SYS','QXLDOD.CAT')) {
        Copy-Item -LiteralPath (Join-Path $MediaRoot $name) -Destination (Join-Path $private $name) -Force
    }
} else { $plan=Get-Content -LiteralPath (Join-Path $private 'PLAN.JSON') -Raw | ConvertFrom-Json }
if($plan.uuid -ne $uuid) { throw 'Provisioning identity changed' }

try {
Write-Stage 'initialize'
# LSA-backed auto-logon, as documented by Microsoft. No persistent registry password.
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public class AgentOSLogon {
 [StructLayout(LayoutKind.Sequential)] struct US {public ushort Length,MaximumLength; public IntPtr Buffer;}
 [StructLayout(LayoutKind.Sequential)] struct OA {public uint Length; public IntPtr Root,Object; public uint Attributes; public IntPtr SD,SQ;}
 [DllImport("advapi32.dll")] static extern uint LsaOpenPolicy(IntPtr system,ref OA attrs,uint access,out IntPtr handle);
 [DllImport("advapi32.dll")] static extern uint LsaStorePrivateData(IntPtr handle,ref US name,ref US data);
 [DllImport("advapi32.dll")] static extern uint LsaNtStatusToWinError(uint status);
 [DllImport("advapi32.dll")] static extern uint LsaClose(IntPtr handle);
 static US Str(string s) {return new US {Length=(ushort)(s.Length*2),MaximumLength=(ushort)((s.Length+1)*2),Buffer=Marshal.StringToHGlobalUni(s)};}
 public static void Save(string password) {
  OA a=new OA(); a.Length=(uint)Marshal.SizeOf(a); IntPtr h;
  uint status=LsaOpenPolicy(IntPtr.Zero,ref a,0x20,out h);
  if(status!=0) throw new Win32Exception((int)LsaNtStatusToWinError(status));
  US n=Str("DefaultPassword"),p=Str(password);
  try {status=LsaStorePrivateData(h,ref n,ref p);if(status!=0)throw new Win32Exception((int)LsaNtStatusToWinError(status));}
  finally {Marshal.FreeHGlobal(n.Buffer);Marshal.ZeroFreeGlobalAllocUnicode(p.Buffer);LsaClose(h);}
 }
}
'@

if(-not $Finalize) {
    Write-Stage 'accounts'
    # QEMU/WSL supplies UTC RTC. Keep Windows timezone independent of the RTC.
    New-ItemProperty -LiteralPath 'HKLM:\SYSTEM\CurrentControlSet\Control\TimeZoneInformation' -Name RealTimeIsUniversal -PropertyType DWord -Value 1 -Force | Out-Null
    $secrets=Get-Content -LiteralPath (Join-Path $private 'SECRETS.JSON') -Raw | ConvertFrom-Json
    $lab=Get-LocalUser -Name $plan.user -ErrorAction SilentlyContinue
    if($lab -and $lab.Description -ne 'AgentOS ordinary acceptance account') { throw 'Existing account preserved' }
    if(-not $lab) { $lab=New-LocalUser -Name $plan.user -Password (ConvertTo-SecureString $secrets.password -AsPlainText -Force) -AccountNeverExpires -PasswordNeverExpires -Description 'AgentOS ordinary acceptance account' }
    if((Get-LocalGroupMember -SID 'S-1-5-32-545').SID.Value -notcontains $lab.SID.Value) { Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $lab }
    $recovery=Get-LocalUser -Name $plan.recoveryUser -ErrorAction SilentlyContinue
    if($recovery -and $recovery.Description -ne 'AgentOS recovery administrator') { throw 'Existing recovery account preserved' }
    if(-not $recovery) { $recovery=New-LocalUser -Name $plan.recoveryUser -Password (ConvertTo-SecureString $secrets.recoveryPassword -AsPlainText -Force) -AccountNeverExpires -PasswordNeverExpires -Description 'AgentOS recovery administrator' }
    if((Get-LocalGroupMember -SID 'S-1-5-32-544').SID.Value -notcontains $recovery.SID.Value) { Add-LocalGroupMember -SID 'S-1-5-32-544' -Member $recovery }
    if((Get-LocalGroupMember -SID 'S-1-5-32-544').SID.Value -contains $lab.SID.Value) { throw 'Ordinary account must not be an administrator' }
    Protect-Path $root $lab.SID.Value
    Copy-Item -LiteralPath (Join-Path $private 'SESSION.PS1') -Destination (Join-Path $root 'session.ps1') -Force
    Protect-Path (Join-Path $root 'session.ps1') $lab.SID.Value
    Write-Json (Join-Path $root 'desktop-state.json') @{}
    Write-Stage 'desktop-acl'
    Protect-Path (Join-Path $root 'desktop-state.json') $lab.SID.Value 'Modify'
    # First install the signed display driver. Windows PE also sees the same INF.
    Write-Stage 'driver-before'
    & "$env:WINDIR\System32\pnputil.exe" /add-driver (Join-Path $private 'QXLDOD.INF') /install | Out-Null
    $driverExit=$LASTEXITCODE
    Write-Stage 'driver-after' -NativeExit $driverExit
    if($driverExit -notin @(0,3010)) { throw 'Signed display driver installation failed' }
    Write-Stage 'lsa-before'
    [AgentOSLogon]::Save($secrets.password)
    Write-Stage 'lsa-after'
    # DPAPI LocalMachine is only for this SYSTEM-only Guest working directory.
    Add-Type -AssemblyName System.Security
    $bytes=[Text.Encoding]::UTF8.GetBytes($secrets.password)
    try { [IO.File]::WriteAllBytes((Join-Path $private 'logon.dpapi'),[Security.Cryptography.ProtectedData]::Protect($bytes,$null,'LocalMachine')) } finally { [Array]::Clear($bytes,0,$bytes.Length) }
    Write-Stage 'dpapi-after'
    # Copy-Item preserves the CD's ReadOnly attribute. Remove only this fixed
    # transient file with Force; otherwise setup exits before registering tasks.
    Remove-Item -LiteralPath (Join-Path $private 'SECRETS.JSON') -Force
    $secrets=$null
    $powershell="$env:WINDIR\System32\WindowsPowerShell\v1.0\powershell.exe"
    Write-Stage 'desktop-task-before'
    $desktopHost=Join-Path $root 'desktop-host.exe'
    if(-not (Test-Path -LiteralPath $desktopHost)) { Add-Type -Path (Join-Path $private 'SESSION.CS') -OutputAssembly $desktopHost -OutputType WindowsApplication }
    Protect-Path $desktopHost $lab.SID.Value
    $interactive=New-ScheduledTaskPrincipal -UserId $lab.SID.Value -LogonType Interactive -RunLevel Limited
    $sessionAction=New-ScheduledTaskAction -Execute $desktopHost
    $sessionSettings=New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
    Register-ScheduledTask -TaskName 'AgentOS-Desktop' -Action $sessionAction -Trigger (New-ScheduledTaskTrigger -AtLogOn -User $lab.SID.Value) -Principal $interactive -Settings $sessionSettings -Force | Out-Null
    Write-Stage 'desktop-task-after'
    Write-Stage 'finalize-task-before'
    $finalAction=New-ScheduledTaskAction -Execute $powershell -Argument ('-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "'+(Join-Path $private 'SETUP.PS1')+'" -ExpectedUuid '+$uuid+' -Finalize')
    $finalSettings=New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Hours 2) -RestartCount 5 -RestartInterval (New-TimeSpan -Minutes 2)
    Register-ScheduledTask -TaskName 'AgentOS-Finalize' -Action $finalAction -Trigger @((New-ScheduledTaskTrigger -AtLogOn -User $lab.SID.Value),(New-ScheduledTaskTrigger -AtStartup)) -User 'SYSTEM' -RunLevel Highest -Settings $finalSettings -Force | Out-Null
    Write-Stage 'finalize-task-after'
    # Dedicated automatic lab: stay awake on AC. Do not alter host power settings.
    & "$env:WINDIR\System32\powercfg.exe" /change standby-timeout-ac 0 | Out-Null
    & "$env:WINDIR\System32\powercfg.exe" /change monitor-timeout-ac 0 | Out-Null
    # An owned automatic lab must fully shut down, not restore a stale hybrid kernel.
    & "$env:WINDIR\System32\powercfg.exe" /hibernate off | Out-Null
    if($LASTEXITCODE -ne 0) { throw 'Unable to disable guest hibernation' }
    New-ItemProperty -LiteralPath 'HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager\Power' -Name HiberbootEnabled -PropertyType DWord -Value 0 -Force | Out-Null
    Write-Stage 'waiting-for-desktop'
    exit 0
}
} catch {
    Write-Stage 'failed' -ErrorCode $_.Exception.HResult
    exit 1
}

# Finalizer runs after OOBE; its fixed offline installer cannot block specialize.
$lab=Get-LocalUser -Name $plan.user
$readyFile=Join-Path $root 'ready.json'
if(Test-Path -LiteralPath $readyFile) {
    Unregister-ScheduledTask -TaskName 'AgentOS-Finalize' -Confirm:$false -ErrorAction SilentlyContinue
    exit 0
}
try {
    $checkpoint=Join-Path $private 'connection-configured.json'
    $configured=$false
    if(Test-Path -LiteralPath $checkpoint) {
        $saved=Get-Content -LiteralPath $checkpoint -Raw | ConvertFrom-Json
        if($saved.id -ne $plan.id -or $saved.uuid -ne $uuid) { throw 'Finalization checkpoint identity changed' }
        $configured=$true
    }
    if(-not $configured) {
    $limit=[DateTime]::UtcNow.AddMinutes(20)
    do {
        $systemSetup=Get-ItemProperty -LiteralPath 'HKLM:\SYSTEM\Setup'
        if($systemSetup.SystemSetupInProgress -eq 0 -and $systemSetup.OOBEInProgress -ne 1) { break }
        Start-Sleep -Seconds 10
    } while([DateTime]::UtcNow -lt $limit)
    if($systemSetup.SystemSetupInProgress -ne 0 -or $systemSetup.OOBEInProgress -eq 1) { throw 'Windows Setup still active' }
    $logon='HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon'
    Add-Type -AssemblyName System.Security
    $bytes=[Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes((Join-Path $private 'logon.dpapi')),$null,'LocalMachine')
    try { [AgentOSLogon]::Save([Text.Encoding]::UTF8.GetString($bytes)) } finally { [Array]::Clear($bytes,0,$bytes.Length) }
    Set-ItemProperty -LiteralPath $logon -Name DefaultUserName -Value $plan.user
    Set-ItemProperty -LiteralPath $logon -Name DefaultDomainName -Value $env:COMPUTERNAME
    Set-ItemProperty -LiteralPath $logon -Name AutoAdminLogon -Value '1'
    Remove-ItemProperty -LiteralPath $logon -Name DefaultPassword -ErrorAction SilentlyContinue
    Remove-ItemProperty -LiteralPath $logon -Name AutoLogonCount -ErrorAction SilentlyContinue
    # Setup's answer/configuration-set caches may contain the one-time password.
    # Only this fresh Guest's known setup caches are removed, after OOBE ended.
    foreach($cache in @("$env:WINDIR\Panther\unattend.xml","$env:WINDIR\Panther\Unattend\unattend.xml","$env:WINDIR\System32\Sysprep\unattend.xml")) {
        if(Test-Path -LiteralPath $cache) { Remove-Item -LiteralPath $cache -Force }
    }
    foreach($cacheRoot in @("$env:SystemDrive\Windows\Panther\UnattendGC","$env:SystemDrive\Windows\Panther\Unattend","$env:SystemDrive\ConfigSetRoot")) {
        if(Test-Path -LiteralPath $cacheRoot) {
            Get-ChildItem -LiteralPath $cacheRoot -Recurse -File -ErrorAction Stop | Where-Object {$_.Name -in @('SECRETS.JSON','HOSTKEY','AUTOUNATTEND.XML','unattend.xml')} | ForEach-Object { Remove-Item -LiteralPath $_.FullName -Force }
        }
    }
    Write-Stage 'installing-openssh'
    . (Join-Path $private 'SSH.PS1')
    Block-AgentOSOpenSsh
    $sshBin=Get-AgentOSOpenSshBin
    if(-not $sshBin) { $sshBin=Join-Path $env:ProgramFiles 'OpenSSH' }
    $sshDir=Join-Path $root 'SSH'
    New-Item -ItemType Directory -Path $sshDir -Force | Out-Null
    Protect-Path $sshDir $lab.SID.Value
    $authorized=Join-Path $sshDir 'authorized_keys'; $hostKey=Join-Path $sshDir 'ssh_host_ed25519_key'
    Copy-Item -LiteralPath (Join-Path $private 'CLIENT.PUB') -Destination $authorized -Force
    Copy-Item -LiteralPath (Join-Path $private 'HOSTKEY') -Destination $hostKey -Force
    Protect-Path $authorized $lab.SID.Value
    Protect-Path $hostKey
    $config=Join-Path $env:ProgramData 'ssh\sshd_config'
    New-Item -ItemType Directory -Path (Split-Path -Parent $config) -Force | Out-Null
    $text=@"
# AgentOS automatic Guest $($plan.id)
Port 22
AddressFamily inet
ListenAddress 0.0.0.0
HostKey $($hostKey.Replace('\','/'))
PubkeyAuthentication yes
PasswordAuthentication no
AuthenticationMethods publickey
AllowUsers $(if($plan.fullControl -eq $true){'agentos-lab agentos-recovery'}else{'agentos-lab'})
AuthorizedKeysFile $($authorized.Replace('\','/'))
AllowAgentForwarding no
AllowTcpForwarding no
PermitTunnel no
PermitTTY no
Subsystem sftp "$($sshBin.Replace('\','/'))/sftp-server.exe"
"@
    [IO.File]::WriteAllText($config,$text,[Text.UTF8Encoding]::new($false))
    Protect-Path $config
    $installed=Initialize-AgentOSOpenSsh -PrivateDirectory $private
    if($installed.RestartNeeded) { Restart-Computer -Force; exit 0 }
    if($installed.Bin -ne $sshBin) { throw 'SSH installation path changed' }
    # Restore and validate our key-only configuration even if MSI touched it.
    [IO.File]::WriteAllText($config,$text,[Text.UTF8Encoding]::new($false))
    Protect-Path $config
    & (Join-Path $sshBin 'sshd.exe') -t -f $config
    if($LASTEXITCODE -ne 0) { throw 'SSH configuration rejected' }
    Set-Service sshd -StartupType Automatic
    if((Get-Service sshd).Status -eq 'Running') { Restart-Service sshd } else { Start-Service sshd }
    Enable-AgentOSOpenSshFirewall -Bin $sshBin
    # Commit configuration before removing its temporary secrets. A reboot at
    # any later step resumes cleanup without needing the deleted working keys.
    $pendingCheckpoint=Join-Path $private 'connection-configured.pending.json'
    Write-Json $pendingCheckpoint @{id=$plan.id;uuid=$uuid}
    Move-Item -LiteralPath $pendingCheckpoint -Destination $checkpoint -Force
    Write-Stage 'connection-configured'
    }
    foreach($name in @('logon.dpapi','HOSTKEY')) {
        $transient=Join-Path $private $name
        if(Test-Path -LiteralPath $transient) { Remove-Item -LiteralPath $transient -Force }
    }
    # Publish ready atomically only after cleanup and the ordinary-user ACL.
    $pendingReady=Join-Path $private 'ready.pending.json'
    Write-Json $pendingReady @{id=$plan.id;uuid=$plan.uuid;user=$plan.user;sid=$lab.SID.Value;setupComplete=$true;credentialsCleaned=$true}
    Protect-Path $pendingReady $lab.SID.Value
    Move-Item -LiteralPath $pendingReady -Destination $readyFile -Force
    Write-Stage 'ready'
    Unregister-ScheduledTask -TaskName 'AgentOS-Finalize' -Confirm:$false
} catch {
    # Do not log exception text: servicing errors can include private source paths.
    Write-Stage 'retry-pending' -ErrorCode $_.Exception.HResult
    exit 1
}
