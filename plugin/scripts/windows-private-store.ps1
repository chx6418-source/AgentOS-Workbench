# Owner-local credential vault. Input is stdin, never a process argument or log.
param([Parameter(Mandatory=$true)][string]$Directory,[ValidateSet('Seal','Inspect','Recover')][string]$Action='Inspect')
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Security
$root=Get-Item -LiteralPath $Directory
if (-not $root.PSIsContainer -or ($root.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Invalid private directory' }
$identity=[Security.Principal.WindowsIdentity]::GetCurrent()
$acl=[Security.AccessControl.DirectorySecurity]::new()
$acl.SetAccessRuleProtection($true,$false)
$acl.SetOwner($identity.User)
foreach($sid in @($identity.User,[Security.Principal.SecurityIdentifier]::new('S-1-5-18'))) {
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
}
$file=Join-Path $root.FullName 'credentials.dpapi'
$entropy=[Text.Encoding]::UTF8.GetBytes('AgentOS windows-unattended-v1')
if($Action -eq 'Seal') {
    if(Test-Path -LiteralPath $file) { throw 'Credentials already exist' }
    [IO.Directory]::SetAccessControl($root.FullName,$acl)
    $plain=[Console]::In.ReadToEnd()
    $data=$plain | ConvertFrom-Json
    if($data.user -ne 'agentos-lab' -or $data.recoveryUser -ne 'agentos-recovery' -or $data.password.Length -lt 14 -or $data.recoveryPassword.Length -lt 14) { throw 'Invalid credentials' }
    $bytes=[Text.Encoding]::UTF8.GetBytes($plain)
    try {
        $encrypted=[Security.Cryptography.ProtectedData]::Protect($bytes,$entropy,[Security.Cryptography.DataProtectionScope]::CurrentUser)
        $stream=[IO.File]::Open($file,[IO.FileMode]::CreateNew)
        try { $stream.Write($encrypted,0,$encrypted.Length) } finally { $stream.Dispose() }
    } finally { [Array]::Clear($bytes,0,$bytes.Length); $plain=$null }
    Write-Output '{"protected":true,"scope":"CurrentUser"}'
} else {
    $bytes=[Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($file),$entropy,[Security.Cryptography.DataProtectionScope]::CurrentUser)
    try {
        $data=[Text.Encoding]::UTF8.GetString($bytes) | ConvertFrom-Json
        if($Action -eq 'Recover') { $data | ConvertTo-Json -Compress }
        else { [ordered]@{protected=$true;id=$data.id;uuid=$data.uuid;user=$data.user;recoveryUser=$data.recoveryUser} | ConvertTo-Json -Compress }
    } finally { [Array]::Clear($bytes,0,$bytes.Length) }
}
