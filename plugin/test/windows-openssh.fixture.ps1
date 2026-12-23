param([string]$Library,[string]$Root)
$ErrorActionPreference='Stop'
. $Library
$builtin=Join-Path $Root 'inbox'
$portable=Join-Path $Root 'Program Files\OpenSSH'
New-Item -ItemType Directory -Path $builtin,$portable -Force|Out-Null
[IO.File]::WriteAllText((Join-Path $builtin 'sshd.exe'),'fixture')
$script:service=@{PathName=(Join-Path $builtin 'sshd.exe')}
$script:starts=0;$script:verified=0;$script:timeout=$false;$script:active=$true
$script:stamp=[DateTime]::UtcNow;$script:boot='boot-1';$script:exitCode=3010
function Get-CimInstance {return $script:service}
function Get-AgentOSBootIdentity {return $script:boot}
function Assert-AgentOSOpenSshInstaller {param($Path);$script:verified++}
function Get-Process {if($script:active){return [pscustomobject]@{Id=12345;StartTime=$script:stamp}}}
function Start-Process {
    param($FilePath,$ArgumentList,$WindowStyle,[switch]$PassThru)
    $script:starts++
    if($WindowStyle -ne 'Hidden' -or $ArgumentList -notcontains 'ADDLOCAL=Server' -or $ArgumentList -notcontains '/qn' -or $ArgumentList -notcontains '/norestart' -or $ArgumentList[1] -ne ('"'+(Join-Path $Root 'OPENSSH.MSI')+'"')){throw 'wrong MSI invocation'}
    foreach($name in @('sshd.exe','sftp-server.exe')){[IO.File]::WriteAllText((Join-Path $portable $name),'fixture')}
    $script:service=@{PathName=('"'+(Join-Path $portable 'sshd.exe')+'"')}
    $p=[pscustomobject]@{Id=12345;StartTime=$script:stamp;Handle=1;ExitCode=$script:exitCode}
    $p|Add-Member ScriptMethod WaitForExit {param($ms);if($ms -ne 600000){throw 'unbounded installer'};return (-not $script:timeout)}
    return $p
}
function Install-Fixture {Initialize-AgentOSOpenSsh -PrivateDirectory $Root -BuiltinBin $builtin -PortableBin $portable}
$a=Install-Fixture
if($a.Bin -ne $builtin -or $starts -ne 0){throw 'inbox replaced'}
$script:service=$null
$b=Install-Fixture
if($b.Bin -ne $portable -or -not $b.RestartNeeded -or $starts -ne 1 -or $verified -ne 1){throw 'offline installation result'}
# A failed Restart-Computer followed by a task retry must still request reboot.
$retry=Install-Fixture
if(-not $retry.RestartNeeded -or $starts -ne 1){throw 'lost persisted reboot requirement'}
$script:boot='boot-2'
$rebooted=Install-Fixture
if($rebooted.RestartNeeded -or $starts -ne 1){throw 'boot change was not verified'}
Remove-Item -LiteralPath (Join-Path $Root 'openssh-installer.json') -Force -ErrorAction SilentlyContinue
$script:service=$null;$script:timeout=$true
try{Install-Fixture;throw 'expected timeout'}catch{if($_.Exception.Message -ne 'OpenSSH installer is still running; wait before retry'){throw}}
try{Install-Fixture;throw 'expected pending guard'}catch{if($_.Exception.Message -ne 'OpenSSH installer is still running; wait before retry'){throw}}
if($starts -ne 2){throw 'concurrent MSI launched'}
# Once the timed-out installer exits, mere presence of its partial service must
# not count as success: rerun the fixed MSI to obtain a definite result.
$script:active=$false;$script:timeout=$false;$script:exitCode=1603
try{Install-Fixture;throw 'unknown install result accepted'}catch{if($_.Exception.Message -ne 'Offline OpenSSH installer exit 1603'){throw}}
if($starts -ne 3){throw 'unknown installer completion was not checked'}
$script:exitCode=0
$finished=Install-Fixture
if($finished.RestartNeeded -or $starts -ne 4){throw 'failed install did not recover'}
$script:rules=@(
    [pscustomobject]@{Name='MSI-random-id';DisplayName='OpenSSH SSH Server Preview (sshd)';Enabled=$true;Program=(Join-Path $portable 'sshd.exe');Action='Allow';LocalPort=22;RemoteAddress='*'},
    [pscustomobject]@{Name='OpenSSH-Server-In-TCP';DisplayName='Inbox';Enabled=$true;Program='Any';Action='Allow';LocalPort=22;RemoteAddress='*'},
    [pscustomobject]@{Name='unrelated';DisplayName='Unrelated';Enabled=$true;Program='other.exe';Action='Allow';LocalPort=443;RemoteAddress='*'}
)
function Get-NetFirewallRule {param($Name,$Direction);if($Name){return $script:rules|Where-Object Name -eq $Name};return $script:rules}
function Get-NetFirewallApplicationFilter {param([Parameter(ValueFromPipeline=$true)]$InputObject);process{return @{Program=$InputObject.Program}}}
function Disable-NetFirewallRule {param([Parameter(ValueFromPipeline=$true)]$InputObject);process{$InputObject.Enabled=$false}}
function Remove-NetFirewallRule {param($Name,[Parameter(ValueFromPipeline=$true)]$InputObject);process{if($InputObject){$Name=$InputObject.Name};$script:rules=@($script:rules|Where-Object Name -ne $Name)}}
function New-NetFirewallRule {
    param($Name,$DisplayName,$Direction,$Action,$Protocol,$LocalPort,$RemoteAddress,$Program,$Profile)
    $script:rules+=[pscustomobject]@{Name=$Name;DisplayName=$DisplayName;Enabled=$true;Program=$Program;Action=$Action;LocalPort=$LocalPort;RemoteAddress=$RemoteAddress;Profile=$Profile}
}
Block-AgentOSOpenSsh
$block=Get-NetFirewallRule -Name 'AgentOS-SSH-Provisioning-Block'
if($block.Action -ne 'Block' -or $block.LocalPort -ne 22 -or $block.Profile -ne 'Any'){throw 'MSI startup not blocked'}
Enable-AgentOSOpenSshFirewall -Bin $portable
if(Get-NetFirewallRule -Name 'AgentOS-SSH-Provisioning-Block'){throw 'block not removed after verified configuration'}
$allows=@($script:rules|Where-Object {$_.Enabled -and $_.Action -eq 'Allow' -and $_.LocalPort -eq 22})
if($allows.Count -ne 1 -or $allows[0].Name -ne 'AgentOS-Lab-SSH' -or $allows[0].RemoteAddress -ne '10.0.2.2' -or $allows[0].Program -ne (Join-Path $portable 'sshd.exe')){throw 'broad SSH rule still enabled'}
if(-not (Get-NetFirewallRule -Name 'unrelated').Enabled){throw 'unrelated firewall rule changed'}
Write-Output 'verified-offline-workflow'
