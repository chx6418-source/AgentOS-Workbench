param([Parameter(Mandatory=$true)][string]$Library)
$ErrorActionPreference='Stop'
$source=[regex]::Match([IO.File]::ReadAllText($Library),"(?s)Add-Type -TypeDefinition @'\r?\n(.*?)\r?\n'@").Groups[1].Value
$native='[DllImport("user32.dll",SetLastError=true)] static extern uint SendInput(uint count,Input[] input,int size);'
$guard='if(!Ready(session))throw new InvalidOperationException("Desktop locked or unavailable");'
if(-not $source.Contains($native) -or -not $source.Contains($guard)) { throw 'Fixture instrumentation target changed' }
# Capture the real producer's events; never send keyboard input to the Host desktop.
$source=$source.Replace($native,@'
public static string Events;
static uint SendInput(uint count,Input[] input,int size) {
 var s=new System.Text.StringBuilder();
 foreach(var i in input)s.Append(i.data.keyboard.vk+","+i.data.keyboard.scan+","+i.data.keyboard.flags+";");
 Events=s.ToString();return count;
}
'@).Replace($guard,'if(session!=123)throw new InvalidOperationException("Fixture session missing");')
Add-Type -TypeDefinition $source
$sample=[string][char]0x7532+"`r`nB`n`t"+[char]0xD83D+[char]0xDE00+"`rC"
[AgentOSDisplay]::Text($sample,123)
$expected='0,30002,4;0,30002,6;13,0,0;13,0,2;0,66,4;0,66,6;13,0,0;13,0,2;9,0,0;9,0,2;0,55357,4;0,55357,6;0,56832,4;0,56832,6;13,0,0;13,0,2;0,67,4;0,67,6;'
if([AgentOSDisplay]::Events -ne $expected) { throw ('Unexpected keyboard sequence: '+[AgentOSDisplay]::Events) }
'verified-unicode-enter-tab-events'
