# Read existing ISO/WIM metadata only. Never execute anything from the image.
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
[Console]::InputEncoding=[Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$request=[Console]::In.ReadToEnd() | ConvertFrom-Json
$source=[string]$request.isoPath
if($source -notmatch '^[a-zA-Z]:[\\/]' -or [IO.Path]::GetExtension($source) -ne '.iso' -or -not (Test-Path -LiteralPath $source -PathType Leaf)) { throw 'Invalid ISO path' }
$index=[int]$request.imageIndex
if($index -lt 1 -or $index -gt 100) { throw 'Invalid image index' }
Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Text;
public static class AgentOSWimInfo {
 public static string Read(string path) {
  using(var file=new FileStream(path,FileMode.Open,FileAccess.Read,FileShare.Read)) {
   byte[] header=new byte[208];if(file.Read(header,0,header.Length)!=header.Length||Encoding.ASCII.GetString(header,0,8)!="MSWIM\0\0\0"||BitConverter.ToUInt32(header,8)<208)throw new InvalidDataException("Invalid WIM header");
   ulong length=BitConverter.ToUInt64(header,72)&0x00ffffffffffffffUL,offset=BitConverter.ToUInt64(header,80),original=BitConverter.ToUInt64(header,88);
   if((header[79]&4)!=0||length!=original||length<2||length>4*1024*1024||length%2!=0||offset<208||offset>(ulong)file.Length||length>(ulong)file.Length-offset)throw new InvalidDataException("Invalid XML resource");
   file.Position=(long)offset;byte[] xml=new byte[(int)length];int read=0;while(read<xml.Length){int n=file.Read(xml,read,xml.Length-read);if(n==0)throw new EndOfStreamException();read+=n;}
   return Encoding.Unicode.GetString(xml).Trim('\0','\uFEFF');
  }
 }
}
'@
$image=Get-DiskImage -ImagePath $source
$wasAttached=$image.Attached
try {
    if(-not $wasAttached) { $image=Mount-DiskImage -ImagePath $source -Access ReadOnly -PassThru }
    $volumes=@($image | Get-Volume | Where-Object {$_.DriveLetter})
    if($volumes.Count -ne 1) { throw 'ISO volume unavailable' }
    $sources=$volumes[0].DriveLetter+':\sources'
    $wims=@('install.wim','install.esd') | ForEach-Object {Join-Path $sources $_} | Where-Object {Test-Path -LiteralPath $_}
    if(@($wims).Count -ne 1) { throw 'One install.wim or install.esd is required' }
    $xml=New-Object System.Xml.XmlDocument
    $xml.XmlResolver=$null
    $settings=New-Object System.Xml.XmlReaderSettings
    $settings.DtdProcessing=[Xml.DtdProcessing]::Prohibit
    $settings.XmlResolver=$null
    $settings.MaxCharactersInDocument=4*1024*1024
    $reader=[Xml.XmlReader]::Create([IO.StringReader]::new([AgentOSWimInfo]::Read([string]@($wims)[0])),$settings)
    try { $xml.Load($reader) } finally { $reader.Dispose() }
    $selected=$xml.SelectSingleNode('/WIM/IMAGE[@INDEX="'+$index+'"]')
    if(-not $selected) { throw 'Selected image index is unavailable' }
    $edition=[string]$selected.WINDOWS.EDITIONID
    if($edition -notmatch '^[a-zA-Z0-9]{1,64}$') { throw 'Unsupported image edition' }
    $key=$null
    $productFile=Join-Path $sources 'product.ini'
    if(Test-Path -LiteralPath $productFile) {
        foreach($line in Get-Content -LiteralPath $productFile) {
            if($line -match '^\s*([^=;]+?)\s*=\s*([A-Z0-9]{5}(?:-[A-Z0-9]{5}){4})\s*$' -and $Matches[1] -ieq $edition) { $key=$Matches[2]; break }
        }
    }
    # Official Enterprise evaluation does not require a product key.
    if(-not $key -and $edition -ne 'EnterpriseEval') { throw 'Image does not provide a matching default setup key; use manual installation' }
    @{edition=$edition;name=[string]$selected.NAME;imageIndex=$index;defaultKey=$key;languages=@($selected.WINDOWS.LANGUAGES.LANGUAGE)} | ConvertTo-Json -Compress
} finally {
    if(-not $wasAttached) { Dismount-DiskImage -ImagePath $source | Out-Null }
}
