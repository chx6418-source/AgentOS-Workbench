# Runs as the ordinary user in its interactive session. No privileged work.
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public class AgentOSDisplay {
 [StructLayout(LayoutKind.Sequential)] struct Mouse { public int x,y; public uint data,flags,time; public IntPtr extra; }
 [StructLayout(LayoutKind.Sequential)] struct Keyboard { public ushort vk,scan; public uint flags,time; public IntPtr extra; }
 [StructLayout(LayoutKind.Explicit)] struct InputData { [FieldOffset(0)] public Mouse mouse; [FieldOffset(0)] public Keyboard keyboard; }
 [StructLayout(LayoutKind.Sequential)] struct Input { public uint type; public InputData data; }
 [DllImport("user32.dll",SetLastError=true)] static extern uint SendInput(uint count,Input[] input,int size);
 [DllImport("user32.dll",SetLastError=true)] static extern IntPtr OpenInputDesktop(uint flags,bool inherit,uint access);
 [DllImport("user32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool GetUserObjectInformation(IntPtr obj,int index,System.Text.StringBuilder data,uint length,out uint needed);
 [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
 [DllImport("kernel32.dll")] public static extern uint WTSGetActiveConsoleSessionId();
 public static bool Ready(int session) {
  if(WTSGetActiveConsoleSessionId()!=session)return false;
  IntPtr desktop=OpenInputDesktop(0,false,1); if(desktop==IntPtr.Zero)return false;
  try {uint needed;var name=new System.Text.StringBuilder(256);return GetUserObjectInformation(desktop,2,name,512,out needed)&&name.ToString()=="Default";}
  finally {CloseDesktop(desktop);}
 }
 public static void Text(string text,int session) {
  if(!Ready(session))throw new InvalidOperationException("Desktop locked or unavailable");
  var events=new System.Collections.Generic.List<Input>(text.Length*2);
  for(int i=0;i<text.Length;i++) {
   char value=text[i];Input down=new Input();down.type=1;
   // VK_PACKET characters do not act as Enter/Tab in modern Windows editors.
   if(value=='\r'||value=='\n'||value=='\t') {
    down.data.keyboard.vk=(ushort)(value=='\t'?9:13);
    if(value=='\r'&&i+1<text.Length&&text[i+1]=='\n')i++;
   } else {down.data.keyboard.scan=value;down.data.keyboard.flags=4;}
   events.Add(down);down.data.keyboard.flags|=2;events.Add(down);
  }
  Input[] input=events.ToArray();
  if(SendInput((uint)input.Length,input,Marshal.SizeOf(typeof(Input)))!=input.Length)throw new InvalidOperationException("Input not fully accepted");
 }
 [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] public struct Mode {
  [MarshalAs(UnmanagedType.ByValTStr, SizeConst=32)] public string name;
  public ushort spec,driver,size,extra; public uint fields;
  public int x,y; public uint orientation,fixedOutput;
  public short color,duplex,yResolution,ttOption,collate;
  [MarshalAs(UnmanagedType.ByValTStr, SizeConst=32)] public string form;
  public ushort logPixels; public uint bits,width,height,flags,frequency,icmMethod,icmIntent,media,dither,reserved1,reserved2,panningWidth,panningHeight;
 }
 [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern bool EnumDisplaySettings(string name,int number,ref Mode mode);
 [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern int ChangeDisplaySettings(ref Mode mode,uint flags);
 public static void FullHD() {
  Mode m=new Mode(); m.size=(ushort)Marshal.SizeOf(m);
  if(EnumDisplaySettings(null,-1,ref m)) {m.width=1920;m.height=1080;m.bits=32;m.fields=0x1c0000;ChangeDisplaySettings(ref m,1);}
 }
}
'@
$identity=[Security.Principal.WindowsIdentity]::GetCurrent()
$actor=[Security.Principal.WindowsPrincipal]::new($identity)
if($env:USERNAME -ne 'agentos-lab' -or $actor.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { exit 1 }
$session=(Get-Process -Id $PID).SessionId
if($session -eq 0) { exit 2 }
$file=Join-Path $env:ProgramData 'AgentOS\desktop-state.json'
$inbox=Join-Path $env:LOCALAPPDATA 'AgentOS\DesktopInbox'
New-Item -ItemType Directory -Path $inbox -Force | Out-Null
for($attempt=0;$attempt -lt 60;$attempt++) {
    $explorer=@(Get-Process explorer -ErrorAction SilentlyContinue | Where-Object {$_.SessionId -eq $session})
    if($explorer.Count -gt 0) { break }
    Start-Sleep -Seconds 2
}
[AgentOSDisplay]::FullHD()
$lastHeartbeat=[DateTime]::MinValue
while($true) {
    if(([DateTime]::UtcNow-$lastHeartbeat).TotalSeconds -ge 2) {
        $bounds=[Windows.Forms.Screen]::PrimaryScreen.Bounds
        $explorer=@(Get-Process explorer -ErrorAction SilentlyContinue | Where-Object {$_.SessionId -eq $session})
        $inputReady=[AgentOSDisplay]::Ready($session)
        $state=[ordered]@{sid=$identity.User.Value;sessionId=$session;pid=$PID;desktopReady=($explorer.Count -gt 0 -and $inputReady);inputDesktopReady=$inputReady;width=$bounds.Width;height=$bounds.Height;updatedAt=[DateTime]::UtcNow.ToString('o')}
        try { [IO.File]::WriteAllText($file,($state | ConvertTo-Json -Compress),[Text.UTF8Encoding]::new($false)) } catch { }
        $lastHeartbeat=[DateTime]::UtcNow
    }
    foreach($request in @(Get-ChildItem -LiteralPath $inbox -Filter '*.request.json' -File | Select-Object -First 5)) {
        if($request.Name -notmatch '^([a-f0-9-]{36})\.request\.json$') { continue }
        $nonce=$Matches[1];$sent=$false
        try {
            if($request.Length -gt 65536) { throw 'Input too large' }
            $message=Get-Content -LiteralPath $request.FullName -Raw -Encoding UTF8 | ConvertFrom-Json
            Remove-Item -LiteralPath $request.FullName
            if($message.nonce -ne $nonce -or $message.text -isnot [string] -or $message.text.Length -lt 1 -or $message.text.Length -gt 8192) { throw 'Invalid input' }
            [AgentOSDisplay]::Text($message.text,$session)
            $sent=$true
        } catch { }
        $response=Join-Path $inbox ($nonce+'.response.json')
        try { [IO.File]::WriteAllText(($response+'.tmp'),(@{nonce=$nonce;sent=$sent}|ConvertTo-Json -Compress),[Text.UTF8Encoding]::new($false));[IO.File]::Move(($response+'.tmp'),$response) } catch { }
    }
    Start-Sleep -Milliseconds 250
}
