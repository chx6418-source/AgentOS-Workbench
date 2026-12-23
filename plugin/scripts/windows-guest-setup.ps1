# Run only inside the selected QEMU Windows Guest, in an elevated PowerShell.
# Default is a read-only plan. -Apply explicitly installs/configures the connection.
param([switch]$Apply)
$ErrorActionPreference = 'Stop'
$plan = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'PLAN.JSON') -Raw | ConvertFrom-Json
if (-not $Apply) {
    Write-Output ('Prepare SSH for VM {0}, ordinary account {1}. No changes made. Run with -Apply inside that Guest to configure.' -f $plan.envId,$plan.user)
    return
}
$machine = Get-CimInstance Win32_ComputerSystem
if ($machine.Manufacturer -notmatch 'QEMU|Red Hat' -or $machine.Model -notmatch 'Standard PC|QEMU') { throw 'Refusing: this is not a QEMU Windows Guest. Never run setup on the host.' }
$actor = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $actor.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Guest administrator approval is required for this one-time setup.' }
if ($plan.user -ne 'agentos-lab' -or $plan.envId -notmatch '^[a-z0-9][a-z0-9._-]{1,63}$') { throw 'Invalid setup plan' }
$marker = 'AgentOS lab SSH ' + $plan.envId
$sshDir = Join-Path $env:ProgramData 'ssh'
$config = Join-Path $sshDir 'sshd_config'
$sshBin = Join-Path $env:WINDIR 'System32\OpenSSH'
$previous = if (Test-Path -LiteralPath $config) { Get-Content -LiteralPath $config -Raw } else { '' }
$owned = $previous.StartsWith('# ' + $marker)
$existingService = Get-Service sshd -ErrorAction SilentlyContinue
if ($existingService -and $existingService.Status -eq 'Running' -and -not $owned) { throw 'Existing SSH service is running; no changes made. Review its configuration separately.' }
$existingUser = Get-LocalUser -Name $plan.user -ErrorAction SilentlyContinue
if ($existingUser -and $existingUser.Description -ne 'AgentOS ordinary acceptance account') { throw 'Existing account is not owned by this setup; no changes made.' }
$capability = Get-WindowsCapability -Online -Name 'OpenSSH.Server~~~~0.0.1.0'
if ($capability.State -ne 'Installed') {
    $installed = Add-WindowsCapability -Online -Name 'OpenSSH.Server~~~~0.0.1.0'
    if ($installed.RestartNeeded) { throw 'Windows requests a restart. Restart normally, then rerun this setup.' }
}
$defaultFile = Join-Path $sshBin 'sshd_config_default'
if ($previous -and -not $owned) {
    if (-not (Test-Path -LiteralPath $defaultFile) -or $previous.Trim() -ne (Get-Content -LiteralPath $defaultFile -Raw).Trim()) { throw 'Existing SSH configuration is customized; it has been preserved.' }
}
if (-not $existingUser) {
    # Owner enters this only inside the Guest. It enables an ordinary-user desktop
    # for GUI acceptance; SSH still accepts keys only. Never save/return the password.
    $password = Read-Host 'Choose a local desktop password for agentos-lab (never send it to the agent)' -AsSecureString
    if ($password.Length -lt 8) { throw 'Use a password of at least 8 characters; account has not been created.' }
    $existingUser = New-LocalUser -Name $plan.user -Password $password -AccountNeverExpires -PasswordNeverExpires -Description 'AgentOS ordinary acceptance account'
    Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $existingUser
}
$admins = Get-LocalGroupMember -SID 'S-1-5-32-544'
if ($admins.SID.Value -contains $existingUser.SID.Value) { throw 'The lab account is an administrator; refusing ordinary-user acceptance.' }

function Protect-AgentOSPath([string]$Path,[bool]$AllowLabRead) {
    $isDirectory = (Get-Item -LiteralPath $Path).PSIsContainer
    $acl = if ($isDirectory) { New-Object Security.AccessControl.DirectorySecurity } else { New-Object Security.AccessControl.FileSecurity }
    $acl.SetAccessRuleProtection($true,$false)
    $acl.SetOwner([Security.Principal.SecurityIdentifier]::new('S-1-5-32-544'))
    foreach ($sid in @('S-1-5-18','S-1-5-32-544')) {
        $rule = [Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($sid),'FullControl','Allow')
        $acl.AddAccessRule($rule)
    }
    if ($AllowLabRead) { $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($existingUser.SID,'ReadAndExecute','Allow')) }
    Set-Acl -LiteralPath $Path -AclObject $acl
}

$connectionDir = Join-Path $env:ProgramData 'AgentOS\SSH'
New-Item -ItemType Directory -Path $connectionDir -Force | Out-Null
Protect-AgentOSPath $connectionDir $true
$authorized = Join-Path $connectionDir 'authorized_keys'
$hostKey = Join-Path $connectionDir 'ssh_host_ed25519_key'
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'CLIENT.PUB') -Destination $authorized -Force
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'HOSTKEY') -Destination $hostKey -Force
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'HOST.PUB') -Destination ($hostKey + '.pub') -Force
Protect-AgentOSPath $authorized $true
Protect-AgentOSPath $hostKey $false
Protect-AgentOSPath ($hostKey + '.pub') $false
New-Item -ItemType Directory -Path $sshDir -Force | Out-Null
if (Test-Path -LiteralPath $config) { Copy-Item -LiteralPath $config -Destination ($config + '.agentos-backup-' + (Get-Date -Format yyyyMMddHHmmss)) }
$configText = @"
# $marker
Port 22
AddressFamily inet
ListenAddress 0.0.0.0
HostKey $($hostKey.Replace('\','/'))
PubkeyAuthentication yes
PasswordAuthentication no
AuthenticationMethods publickey
AllowUsers agentos-lab
AuthorizedKeysFile $($authorized.Replace('\','/'))
AllowAgentForwarding no
AllowTcpForwarding no
PermitTunnel no
PermitTTY no
Subsystem sftp $($sshBin.Replace('\','/'))/sftp-server.exe
"@
[IO.File]::WriteAllText($config,$configText,[Text.UTF8Encoding]::new($false))
& (Join-Path $sshBin 'sshd.exe') -t -f $config
if ($LASTEXITCODE -ne 0) { throw 'SSH configuration validation failed; service was not started.' }
# QEMU SLIRP host forwarding reaches the Guest from 10.0.2.2 only.
$ruleName = 'AgentOS-Lab-SSH'
$priorRule = Get-NetFirewallRule -Name $ruleName -ErrorAction SilentlyContinue
if ($priorRule) { Remove-NetFirewallRule -Name $ruleName }
New-NetFirewallRule -Name $ruleName -DisplayName 'AgentOS lab SSH from QEMU host only' -Direction Inbound -Action Allow -Protocol TCP -LocalPort 22 -RemoteAddress '10.0.2.2' -Program (Join-Path $sshBin 'sshd.exe') -Profile Any | Out-Null
Get-NetFirewallRule -Name 'OpenSSH-Server-In-TCP' -ErrorAction SilentlyContinue | Disable-NetFirewallRule | Out-Null
Set-Service sshd -StartupType Automatic
if ((Get-Service sshd).Status -eq 'Running') { Restart-Service sshd } else { Start-Service sshd }
$result = [ordered]@{envId=$plan.envId; computer=$env:COMPUTERNAME; user=$plan.user; sid=$existingUser.SID.Value; administrator=$false; service=(Get-Service sshd).Status.ToString(); hostPublicKey=(Get-Content -LiteralPath ($hostKey+'.pub') -Raw).Trim(); configuredAt=[DateTime]::UtcNow.ToString('o')}
$result | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $connectionDir 'setup-result.json') -Encoding UTF8
$result | ConvertTo-Json
