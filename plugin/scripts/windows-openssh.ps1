# Fixed offline installer. Dot-sourced only by the UUID-bound SYSTEM bootstrap.
# -VerifyOnly is read-only and also runs on the Host before a Guest is started.
param([switch]$VerifyOnly,[string]$InstallerPath)
function Assert-AgentOSOpenSshInstaller([string]$Path) {
    $file=Get-Item -LiteralPath $Path -ErrorAction Stop
    if($file.PSIsContainer -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $file.Length -ne 6889472) { throw 'Invalid offline OpenSSH package' }
    $sha=[Security.Cryptography.SHA256]::Create()
    try { $hash=([BitConverter]::ToString($sha.ComputeHash([IO.File]::ReadAllBytes($Path)))).Replace('-','') } finally { $sha.Dispose() }
    if($hash -ne '788D8643464A01EB63640A2FD746F9ED23D106B5A901A35F88DC8CD40E446AC9') { throw 'Offline OpenSSH digest mismatch' }
    # A PowerShell 7 Host may pass its module path to Windows PowerShell 5.1.
    # Load the native signature cmdlet explicitly, without changing Host policy.
    Import-Module (Join-Path $PSHOME 'Modules\Microsoft.PowerShell.Security\Microsoft.PowerShell.Security.psd1') -ErrorAction Stop
    $signature=Get-AuthenticodeSignature -LiteralPath $Path
    if($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch '^CN=Microsoft Corporation, O=Microsoft Corporation,') { throw 'Offline OpenSSH Microsoft signature not valid' }
}
function Get-AgentOSBootIdentity {
    return (Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToUniversalTime().Ticks.ToString()
}
function Get-AgentOSOpenSshBin(
    [string]$BuiltinBin=(Join-Path $env:WINDIR 'System32\OpenSSH'),
    [string]$PortableBin=(Join-Path $env:ProgramFiles 'OpenSSH')
) {
    $service=Get-CimInstance Win32_Service -Filter "Name='sshd'"
    if($service) {
        foreach($bin in @($BuiltinBin,$PortableBin)) {
            $expected=Join-Path $bin 'sshd.exe'
            if($service.PathName.Trim('"') -eq $expected -and (Test-Path -LiteralPath $expected -PathType Leaf)) { return $bin }
        }
        throw 'An unexpected SSH service is preserved'
    }
    return $null
}
function Initialize-AgentOSOpenSsh(
    [string]$PrivateDirectory,
    [string]$BuiltinBin=(Join-Path $env:WINDIR 'System32\OpenSSH'),
    [string]$PortableBin=(Join-Path $env:ProgramFiles 'OpenSSH')
) {
    $pending=Join-Path $PrivateDirectory 'openssh-installer.json'
    $boot=Get-AgentOSBootIdentity
    $previous=$null
    if(Test-Path -LiteralPath $pending) {
        $previous=Get-Content -LiteralPath $pending -Raw | ConvertFrom-Json
        if($previous.state -eq 'running' -and $previous.boot -eq $boot) {
            $active=Get-Process -Id $previous.pid -ErrorAction SilentlyContinue
            if($active -and $active.StartTime.ToUniversalTime().Ticks -eq $previous.startedTicks) { throw 'OpenSSH installer is still running; wait before retry' }
        }
    }
    $bin=Get-AgentOSOpenSshBin -BuiltinBin $BuiltinBin -PortableBin $PortableBin
    if($bin -and -not $previous) { return @{Bin=$bin;RestartNeeded=$false} }
    if($previous.state -eq 'completed' -and $previous.exitCode -in @(0,3010)) {
        if($bin -ne $PortableBin -or -not (Test-Path -LiteralPath (Join-Path $bin 'sftp-server.exe') -PathType Leaf)) { throw 'Completed offline SSH installation is incomplete' }
        # Keep the receipt across failed reboot requests; only a different boot
        # can discharge a definite 3010 result.
        return @{Bin=$bin;RestartNeeded=($previous.exitCode -eq 3010 -and $previous.boot -eq $boot)}
    }
    # An exited/timed-out process has no trustworthy exit result. Re-run the
    # same pinned MSI idempotently instead of trusting a partial service entry.
    $installer=Join-Path $PrivateDirectory 'OPENSSH.MSI'
    Assert-AgentOSOpenSshInstaller $installer
    $process=Start-Process -FilePath (Join-Path $env:WINDIR 'System32\msiexec.exe') -ArgumentList @('/i',('"'+$installer+'"'),'ADDLOCAL=Server','/qn','/norestart') -WindowStyle Hidden -PassThru
    $handle=$process.Handle # Hold the handle so ExitCode remains available.
    [IO.File]::WriteAllText($pending,(@{state='running';pid=$process.Id;startedTicks=$process.StartTime.ToUniversalTime().Ticks;boot=$boot}|ConvertTo-Json -Compress),[Text.UTF8Encoding]::new($false))
    if(-not $process.WaitForExit(600000)) { throw 'OpenSSH installer is still running; wait before retry' }
    $exitCode=$process.ExitCode
    [IO.File]::WriteAllText($pending,(@{state='completed';exitCode=$exitCode;boot=$boot}|ConvertTo-Json -Compress),[Text.UTF8Encoding]::new($false))
    if($exitCode -notin @(0,3010)) { throw ('Offline OpenSSH installer exit '+$exitCode) }
    $bin=Get-AgentOSOpenSshBin -BuiltinBin $BuiltinBin -PortableBin $PortableBin
    if($bin -ne $PortableBin -or -not (Test-Path -LiteralPath (Join-Path $bin 'sftp-server.exe') -PathType Leaf)) { throw 'Offline SSH service path not verified' }
    return @{Bin=$PortableBin;RestartNeeded=($exitCode -eq 3010)}
}
function Block-AgentOSOpenSsh {
    # MSI starts sshd and creates an allow rule. A temporary block takes
    # precedence throughout installation, including 3010 and failed retries.
    if(-not (Get-NetFirewallRule -Name 'AgentOS-SSH-Provisioning-Block' -ErrorAction SilentlyContinue)) {
        New-NetFirewallRule -Name 'AgentOS-SSH-Provisioning-Block' -DisplayName 'AgentOS SSH provisioning' -Direction Inbound -Action Block -Protocol TCP -LocalPort 22 -Profile Any | Out-Null
    }
}
function Enable-AgentOSOpenSshFirewall([string]$Bin) {
    $exe=Join-Path $Bin 'sshd.exe'
    foreach($rule in @(Get-NetFirewallRule -Direction Inbound)) {
        if($rule.Name -eq 'AgentOS-Lab-SSH' -or $rule.Name -eq 'AgentOS-SSH-Provisioning-Block') { continue }
        $application=$rule | Get-NetFirewallApplicationFilter
        if($rule.Name -eq 'OpenSSH-Server-In-TCP' -or $rule.DisplayName -eq 'OpenSSH SSH Server Preview (sshd)' -or $application.Program -eq $exe) {
            $rule | Disable-NetFirewallRule | Out-Null
        }
    }
    # Recreate only our own fixed rule so a previous partial attempt cannot
    # retain a stale program path, scope or port filter.
    Get-NetFirewallRule -Name 'AgentOS-Lab-SSH' -ErrorAction SilentlyContinue | Remove-NetFirewallRule
    New-NetFirewallRule -Name 'AgentOS-Lab-SSH' -DisplayName 'AgentOS Guest SSH from local QEMU only' -Direction Inbound -Action Allow -Protocol TCP -LocalPort 22 -RemoteAddress '10.0.2.2' -Program $exe -Profile Any | Out-Null
    Remove-NetFirewallRule -Name 'AgentOS-SSH-Provisioning-Block'
}
if($VerifyOnly) {
    $ErrorActionPreference='Stop'
    Assert-AgentOSOpenSshInstaller $InstallerPath
    Write-Output 'verified-microsoft-openssh'
}
