// Owner-local unattended provisioning. Never accepts a command/script from MCP.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {buildSeedIso} from './backends/iso9660.js';
import {readWindowsDisplayDrivers} from './windows-display.js';
import {readWindowsOpenSshInstaller,WINDOWS_OPENSSH_INSTALLER} from './windows-openssh.js';
import {fail,run,writeJsonAtomic,readJsonFile} from './util.js';
import {validateInstallParent} from './storage.js';
import {powershellLiteral} from './windows-guest.js';

export const WINDOWS_INSTALL_PROFILE='windows-unattended-v1';
const scripts=fileURLToPath(new URL('../scripts/',import.meta.url));
const digest=bytes=>crypto.createHash('sha256').update(bytes).digest('hex');
const uuidPattern=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const xml=s=>String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'",'&apos;');
const component=(name,body)=>`<component name="${name}" processorArchitecture="amd64" publicKeyToken="31bf3856ad364e35" language="neutral" versionScope="nonSxS">${body}</component>`;
function validatePlan(p){
  if(p?.version!==1||!/^[a-z0-9][a-z0-9._-]{1,63}$/.test(p.id)||!uuidPattern.test(p.uuid)||p.user!=='agentos-lab'||p.recoveryUser!=='agentos-recovery'||!Number.isInteger(p.imageIndex)||p.imageIndex<1||p.imageIndex>100||!['zh-CN','en-US'].includes(p.locale))throw fail('INVALID_INSTALL_PLAN','自动安装计划无效');
}
function validateSecrets(s){
  for(const key of ['password','recoveryPassword'])if(typeof s?.[key]!=='string'||s[key].length<14||s[key].length>128||/[\x00-\x1f]/.test(s[key]))throw fail('INVALID_INSTALL_CREDENTIAL','自动安装凭据无效');
  if(s.productKey!==undefined&&!/^[A-Z0-9]{5}(?:-[A-Z0-9]{5}){4}$/.test(s.productKey))throw fail('INVALID_IMAGE_KEY','安装镜像的版本标识无效');
}
export function validateWindowsImageInfo(info,plan){
  // Microsoft's Enterprise evaluation is explicitly keyless. Do not generalize
  // that exception to retail/volume editions or accept a malformed supplied key.
  const keyless=info?.edition==='EnterpriseEval'&&info.defaultKey==null;
  const hasKey=/^[A-Z0-9]{5}(?:-[A-Z0-9]{5}){4}$/.test(info?.defaultKey||'');
  if(info?.imageIndex!==plan.imageIndex||!Array.isArray(info.languages)||!info.languages.includes(plan.locale)||(!keyless&&!hasKey))throw fail('WINDOWS_IMAGE_MISMATCH','所选镜像序号、语言或版本与 ISO 不匹配，未开始自动安装');
  return keyless?{}:{productKey:info.defaultKey};
}
export function assertFreshWindowsDisk(env){
  if(env?.managedOwner||env?.backend!=='qemu'||env.kind!=='guided'||!/^qemu-windows-/.test(env.image||'')||env.runtime!=='wsl-standard'||env.status!=='created'||env.pid||env.windowsInstall||!uuidPattern.test(env.freshDisk?.uuid||''))throw fail('FRESH_DISK_REQUIRED','自动安装只接受本次新建、尚未启动的 Windows 系统盘；旧电脑不会被重装');
  try{
    validateInstallParent(path.dirname(env.diskFile));
    const stat=fs.lstatSync(env.diskFile);
    if(!stat.isFile()||stat.isSymbolicLink()||stat.size>64*1024*1024||digest(fs.readFileSync(env.diskFile))!==env.freshDisk.sha256)throw Error('used disk');
  }catch{throw fail('FRESH_DISK_REQUIRED','系统盘已变化或归属无法确认，未执行自动分区');}
}
function bootstrapSource(plan){
  validatePlan(plan);
  return `$ErrorActionPreference='Stop'; $u=(Get-CimInstance Win32_ComputerSystemProduct).UUID; if($u -ne '${plan.uuid}'){throw 'Guest binding mismatch'}; $v=@(Get-CimInstance Win32_LogicalDisk | Where-Object {$_.DriveType -eq 5 -and $_.VolumeName -eq 'AGENTOS_AUTO'}); if($v.Count -ne 1){throw 'Private setup CD missing'}; & ([scriptblock]::Create([IO.File]::ReadAllText(($v[0].DeviceID+'\\SETUP.PS1')))) -MediaRoot ($v[0].DeviceID+'\\') -ExpectedUuid '${plan.uuid}'`;
}
export function buildWindowsInstallAnswer(plan,secrets){
  validatePlan(plan);validateSecrets(secrets);
  // Deployment/RunSynchronousCommand/Path is limited to 259 characters.
  // Fixed UUID-bound bootstrap code lives on the private CD, never in argv.
  const cmd=`powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "$v=@(Get-CimInstance Win32_LogicalDisk|? DriveType -eq 5|? VolumeName -eq AGENTOS_AUTO);if($v.Count -ne 1){exit 1};& ($v[0].DeviceID+'\\BOOT.PS1')"`;
  const locale=`<InputLocale>${plan.locale==='zh-CN'?'0804:00000804':'0409:00000409'}</InputLocale><SystemLocale>${plan.locale}</SystemLocale><UILanguage>${plan.locale}</UILanguage><UserLocale>${plan.locale}</UserLocale>`;
  const display='<Display><ColorDepth>32</ColorDepth><HorizontalResolution>1920</HorizontalResolution><VerticalResolution>1080</VerticalResolution><RefreshRate>60</RefreshRate></Display>';
  return '<?xml version="1.0" encoding="utf-8"?>\r\n<unattend xmlns="urn:schemas-microsoft-com:unattend" xmlns:wcm="http://schemas.microsoft.com/WMIConfig/2002/State">'+
    '<settings pass="windowsPE">'+component('Microsoft-Windows-International-Core-WinPE',`<SetupUILanguage><UILanguage>${plan.locale}</UILanguage></SetupUILanguage>${locale}`)+
    component('Microsoft-Windows-Setup','<UseConfigurationSet>true</UseConfigurationSet><DiskConfiguration><Disk wcm:action="add"><DiskID>0</DiskID><WillWipeDisk>true</WillWipeDisk><CreatePartitions>'+ 
      '<CreatePartition wcm:action="add"><Order>1</Order><Type>EFI</Type><Size>260</Size></CreatePartition><CreatePartition wcm:action="add"><Order>2</Order><Type>MSR</Type><Size>16</Size></CreatePartition><CreatePartition wcm:action="add"><Order>3</Order><Type>Primary</Type><Extend>true</Extend></CreatePartition></CreatePartitions><ModifyPartitions>'+ 
      '<ModifyPartition wcm:action="add"><Order>1</Order><PartitionID>1</PartitionID><Format>FAT32</Format><Label>System</Label></ModifyPartition><ModifyPartition wcm:action="add"><Order>2</Order><PartitionID>3</PartitionID><Format>NTFS</Format><Label>Windows</Label><Letter>C</Letter></ModifyPartition></ModifyPartitions></Disk><WillShowUI>OnError</WillShowUI></DiskConfiguration>'+ 
      `<ImageInstall><OSImage><InstallFrom><MetaData wcm:action="add"><Key>/IMAGE/INDEX</Key><Value>${plan.imageIndex}</Value></MetaData></InstallFrom><InstallTo><DiskID>0</DiskID><PartitionID>3</PartitionID></InstallTo><WillShowUI>OnError</WillShowUI></OSImage></ImageInstall>`+
      '<UserData><AcceptEula>true</AcceptEula><FullName>AgentOS</FullName><Organization>AgentOS local lab</Organization>'+(secrets.productKey?`<ProductKey><Key>${xml(secrets.productKey)}</Key><WillShowUI>Never</WillShowUI></ProductKey>`:'')+'</UserData>')+
    component('Microsoft-Windows-PnpCustomizationsWinPE','<DriverPaths><PathAndCredentials wcm:keyValue="1" wcm:action="add"><Path>%configsetroot%</Path></PathAndCredentials></DriverPaths>')+'</settings>'+
    '<settings pass="specialize">'+component('Microsoft-Windows-Deployment',`<RunSynchronous><RunSynchronousCommand wcm:action="add"><Order>1</Order><Description>Configure this AgentOS Guest</Description><Path>${xml(cmd)}</Path><WillReboot>Never</WillReboot></RunSynchronousCommand></RunSynchronous>`)+
    component('Microsoft-Windows-Shell-Setup',`<ComputerName>AO-${plan.uuid.replaceAll('-','').slice(0,10)}</ComputerName>${display}`)+'</settings>'+
    '<settings pass="oobeSystem">'+component('Microsoft-Windows-International-Core',locale)+component('Microsoft-Windows-Shell-Setup',display+
      `<AutoLogon><Password><Value>${xml(secrets.password)}</Value><PlainText>true</PlainText></Password><Enabled>true</Enabled><Username>agentos-lab</Username><LogonCount>2</LogonCount></AutoLogon>`+
      '<OOBE><HideEULAPage>true</HideEULAPage><HideOnlineAccountScreens>true</HideOnlineAccountScreens><HideWirelessSetupInOOBE>true</HideWirelessSetupInOOBE><ProtectYourPC>3</ProtectYourPC></OOBE>')+'</settings></unattend>\r\n';
}
export function buildWindowsInstallMedia(plan,material){
  const files=[{name:'AUTOUNATTEND.XML',content:buildWindowsInstallAnswer(plan,material)},
    {name:'BOOT.PS1',content:Buffer.concat([Buffer.from([0xef,0xbb,0xbf]),Buffer.from(bootstrapSource(plan),'utf8')])},
    {name:'PLAN.JSON',content:JSON.stringify(plan)},
    {name:'SECRETS.JSON',content:JSON.stringify({password:material.password,recoveryPassword:material.recoveryPassword})},
    ...[['SETUP.PS1','windows-auto-setup.ps1'],['SESSION.PS1','windows-desktop-session.ps1'],['SSH.PS1','windows-openssh.ps1']].map(([name,file])=>({name,content:Buffer.concat([Buffer.from([0xef,0xbb,0xbf]),fs.readFileSync(path.join(scripts,file))])})),
    {name:'SESSION.CS',content:fs.readFileSync(path.join(scripts,'windows-desktop-host.cs'))},
    {name:'CLIENT.PUB',content:material.clientPublic},{name:'HOST.PUB',content:material.hostPublic},{name:'HOSTKEY',content:material.hostPrivate},...readWindowsDisplayDrivers(),readWindowsOpenSshInstaller()];
  const iso=buildSeedIso({volumeId:'AGENTOS_AUTO',longNames:true,files});
  return {iso,sha256:digest(iso),profile:WINDOWS_INSTALL_PROFILE};
}
function privateRoot(registry,env){
  if(!/^[a-z0-9][a-z0-9._-]{1,63}$/.test(env.id))throw fail('INVALID_ENV','自动安装标识无效');
  return path.join(registry.home,'private-windows',env.id);
}
// Validate before any VM stop/delete. Return a narrow cleanup to run only after
// the owned VM stopped. Never recurse: user-added files remain in place.
export function privateWindowsCleanup(registry,env){
  if(env.windowsInstall?.profile!==WINDOWS_INSTALL_PROFILE)return null;
  const root=privateRoot(registry,env);
  const names=['setup.iso','plan.json','client_ed25519','client_ed25519.pub','known_hosts','guest_host_ed25519','guest_host_ed25519.pub','credentials.dpapi'];
  function verify(){
    try{
      validateInstallParent(root);
      const plan=readJsonFile(path.join(root,'plan.json'));validatePlan(plan);
      if(plan.id!==env.id||plan.uuid!==env.vmUuid||(env.keyFile&&path.resolve(env.keyFile)!==path.join(root,'client_ed25519')))throw Error('binding');
      for(const name of names){const f=path.join(root,name);if(fs.existsSync(f)&&(!fs.lstatSync(f).isFile()||fs.lstatSync(f).isSymbolicLink()))throw Error('linked file');}
    }catch{throw fail('ENV_NOT_OWNED','自动安装材料归属不匹配，未删除文件');}
  }
  verify();
  return ()=>{
    verify();
    for(const name of names)fs.rmSync(path.join(root,name),{force:true});
    const exchange=path.join(root,'exchange');
    if(fs.existsSync(exchange)&&!fs.lstatSync(exchange).isSymbolicLink()&&fs.readdirSync(exchange).length===0)fs.rmdirSync(exchange);
    if(fs.readdirSync(root).length===0)fs.rmdirSync(root);
  };
}
export function verifyWindowsInstallMedia(registry,env){
  const file=path.join(privateRoot(registry,env),'setup.iso');
  try{
    validateInstallParent(path.dirname(file));const stat=fs.lstatSync(file);
    if(env.windowsInstall?.profile!==WINDOWS_INSTALL_PROFILE||!stat.isFile()||stat.isSymbolicLink()||stat.size>16*1024*1024||digest(fs.readFileSync(file))!==env.windowsInstall.mediaSha256)throw Error('media mismatch');
  }catch{throw fail('INSTALL_MEDIA_INVALID','这台电脑的私有自动安装盘缺失或校验失败，未启动');}
  return file;
}
export function verifyWindowsDesktop(state,identity,plan){
  if(identity?.administrator!==false||identity.user?.toLowerCase()!==plan.user||state?.protocol!=='agentos-windows-ready-v1'||state.id!==plan.id||state.uuid!==plan.uuid||state.user!==plan.user||state.sid!==identity.sid||state.administrator!==false||state.setupComplete!==true||state.credentialsCleaned!==true||!Number.isInteger(state.sessionId)||state.sessionId<1||state.sessionId!==state.activeSessionId||state.sessionLive!==true||state.desktopReady!==true||state.inputDesktopReady!==true||state.width<1920||state.height<1080)throw fail('DESKTOP_NOT_READY','普通账户、高清桌面或初始化尚未就绪，继续等待');
  return {ready:true,user:state.user,sid:state.sid,width:state.width,height:state.height};
}

// Windows OOBE can clear AutoAdminLogon after the first temporary desktop.
// Recovery is restricted to an undelivered installation with a stale session;
// the Guest helper independently refuses active/locked user sessions and retries.
function firstLogonRecoveryNeeded(env,state,identity,plan,stage){
  return plan.fullControl===true&&env.windowsInstall?.state!=='ready'&&stage?.stage==='ready'&&
    identity?.administrator===false&&identity.user?.toLowerCase()===plan.user&&
    state?.protocol==='agentos-windows-ready-v1'&&state.id===plan.id&&state.uuid===plan.uuid&&
    state.user===plan.user&&state.sid===identity.sid&&state.administrator===false&&
    state.setupComplete===true&&state.credentialsCleaned===true&&state.sessionLive===false;
}
export function windowsFirstLogonRecovery(plan){
  validatePlan(plan);
  // Line-delimited stdin avoids cmd.exe's 8191-character command limit and the
  // Windows SSH pipe's delayed EOF; no credential is passed in argv or output.
  return {command:`$s=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadLine())); & ([scriptblock]::Create($s)) -ExpectedId ${powershellLiteral(plan.id)} -ExpectedUuid ${powershellLiteral(plan.uuid)} -Repair`,
    input:fs.readFileSync(path.join(scripts,'windows-logon-recovery.ps1')).toString('base64')+'\n'};
}

// This command verifies a process in the *console* session, not SSH's session 0.
export const WINDOWS_DESKTOP_COMMAND=`$root=Join-Path $env:ProgramData 'AgentOS'; $s=Get-Content -LiteralPath (Join-Path $root 'desktop-state.json') -Raw | ConvertFrom-Json; $p=Get-Content -LiteralPath (Join-Path $root 'ready.json') -Raw | ConvertFrom-Json; Add-Type -TypeDefinition 'using System.Runtime.InteropServices; public class AOConsole { [DllImport("kernel32.dll")] public static extern uint WTSGetActiveConsoleSessionId(); }'; $i=[Security.Principal.WindowsIdentity]::GetCurrent(); $pr=[Security.Principal.WindowsPrincipal]::new($i); $process=Get-Process -Id $s.pid -ErrorAction SilentlyContinue; [ordered]@{protocol='agentos-windows-ready-v1';id=$p.id;uuid=$p.uuid;user=$env:USERNAME;sid=$i.User.Value;administrator=$pr.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator);setupComplete=$p.setupComplete;credentialsCleaned=$p.credentialsCleaned;sessionId=$s.sessionId;activeSessionId=[int][AOConsole]::WTSGetActiveConsoleSessionId();sessionLive=($null -ne $process -and $process.SessionId -eq $s.sessionId -and $s.sid -eq $i.User.Value -and ([DateTime]::UtcNow-[DateTime]$s.updatedAt).TotalSeconds -lt 30);desktopReady=$s.desktopReady;inputDesktopReady=$s.inputDesktopReady;width=$s.width;height=$s.height} | ConvertTo-Json -Compress`;

const bootstrapStages=new Set(['initialize','accounts','desktop-acl','driver-before','driver-after','lsa-before','lsa-after','dpapi-after','desktop-task-before','desktop-task-after','finalize-task-before','finalize-task-after','waiting-for-desktop','installing-openssh','connection-configured','ready','failed','retry-pending']);
export function readWindowsInstallStage(log,plan){
  let result=null;
  for(const line of String(log||'').slice(-16000).split(/\r?\n/)){
    if(!line.startsWith('AGENTOS_SETUP_V1 '))continue;
    try{
      const row=JSON.parse(line.slice(17));
      if(row.protocol!=='agentos-setup-v1'||row.id!==plan.id||row.uuid!==plan.uuid||!bootstrapStages.has(row.stage))continue;
      result={stage:row.stage};
      for(const key of ['nativeExit','errorCode'])if(Number.isInteger(row[key])&&row[key]>=-2147483648&&row[key]<=2147483647)result[key]=row[key];
      if(bootstrapStages.has(row.failedStage))result.failedStage=row.failedStage;
    }catch{/* Ignore firmware output, truncated lines and arbitrary Guest text. */}
  }
  return result;
}
export function createWindowsInstallService({registry,backend,canManage,runImpl=run,inspectMediaImpl=null,now=Date.now,sleep=ms=>new Promise(r=>setTimeout(r,ms))}){
  const authorize=()=>{if(!canManage())throw fail('APPROVAL_REQUIRED','控制台管理权限已关闭，自动安装后续步骤已停止');};
  async function execute(args,options={}){const r=await runImpl(args,{timeoutMs:30000,...options});if(r.code!==0||r.timedOut||r.missing)throw fail('INSTALL_PREPARE_FAILED','自动安装准备失败；私有凭据和详细命令未写入日志');return r.stdout;}
  return {
    environment:id=>registry.get(id),
    async prepare(env,options={}){
      authorize();assertFreshWindowsDisk(env);
      if(process.platform!=='win32')throw fail('HOST_NOT_SUPPORTED','当前自动安装需要 Windows 标准主机');
      const plan={version:1,id:env.id,uuid:env.freshDisk.uuid,user:'agentos-lab',recoveryUser:'agentos-recovery',fullControl:true,imageIndex:options.imageIndex??1,locale:options.locale??'zh-CN'};validatePlan(plan);
      const system=path.join(process.env.SystemRoot||'C:\\Windows','System32');const ps=path.join(system,'WindowsPowerShell','v1.0','powershell.exe');
      readWindowsOpenSshInstaller();
      await execute([ps,'-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',path.join(scripts,'windows-openssh.ps1'),'-VerifyOnly','-InstallerPath',WINDOWS_OPENSSH_INSTALLER]);
      let imageInfo;
      try{imageInfo=inspectMediaImpl?await inspectMediaImpl(env,plan):JSON.parse(await execute([ps,'-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',path.join(scripts,'windows-image-info.ps1')],{input:JSON.stringify({isoPath:env.isoFile,imageIndex:plan.imageIndex}),timeoutMs:60000}));}
      catch{throw fail('WINDOWS_IMAGE_UNSUPPORTED','无法读取此 ISO 的版本或默认安装标识，请检查镜像序号与完整性，或选择手动安装');}
      const imageMaterial=validateWindowsImageInfo(imageInfo,plan);
      const root=privateRoot(registry,env);validateInstallParent(path.dirname(root));
      if(fs.existsSync(root))throw fail('INSTALL_ALREADY_PREPARED','此电脑已有安装材料，请继续原安装，不会覆盖凭据');
      fs.mkdirSync(root,{recursive:true,mode:0o700});
      let persisted=false;
      try{
      const vault={...plan,...imageMaterial,password:'Aa1!'+crypto.randomBytes(24).toString('base64url'),recoveryPassword:'Bb2!'+crypto.randomBytes(24).toString('base64url')};
      await execute([ps,'-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',path.join(scripts,'windows-private-store.ps1'),'-Directory',root,'-Action','Seal'],{input:JSON.stringify(vault)});
      authorize();
      const keygen=path.join(system,'OpenSSH','ssh-keygen.exe'),keyFile=path.join(root,'client_ed25519'),hostKey=path.join(root,'guest_host_ed25519');
      for(const file of [keyFile,hostKey])await execute([keygen,'-t','ed25519','-N','','-q','-f',file]);
      const hostPublic=fs.readFileSync(hostKey+'.pub','utf8').trim().split(/\s+/).slice(0,2).join(' ');
      const knownHostsFile=path.join(root,'known_hosts');fs.writeFileSync(knownHostsFile,`agentos-${env.id} ${hostPublic}\n`,{flag:'wx',mode:0o600});
      const media=buildWindowsInstallMedia(plan,{...vault,clientPublic:fs.readFileSync(keyFile+'.pub'),hostPublic,hostPrivate:fs.readFileSync(hostKey)});
      fs.writeFileSync(path.join(root,'setup.iso'),media.iso,{flag:'wx',mode:0o600});
      writeJsonAtomic(path.join(root,'plan.json'),plan);
      fs.mkdirSync(path.join(root,'exchange'),{mode:0o700});
      authorize();assertFreshWindowsDisk(registry.get(env.id));
      await registry.update(env.id,{guestOs:'windows',networkMode:env.networkMode==='internet'?'internet':'isolated',smp:env.smp??4,graphics:'qxl',displayMode:'tigervnc',vmUuid:plan.uuid,windowsInstallState:'prepared',windowsInstall:{profile:WINDOWS_INSTALL_PROFILE,state:'prepared',mediaSha256:media.sha256,blankDiskSha256:env.freshDisk.sha256},freshDisk:null});
      persisted=true;
      return {id:env.id,profile:WINDOWS_INSTALL_PROFILE,state:'prepared'};
      }catch(error){
        if(!persisted){
          // This invocation created root. Never remove pre-existing roots or
          // unknown files; rollback only fixed generated files without links.
          validateInstallParent(root);
          for(const name of ['setup.iso','plan.json','client_ed25519','client_ed25519.pub','known_hosts','guest_host_ed25519','guest_host_ed25519.pub','credentials.dpapi']){
            const file=path.join(root,name);if(fs.existsSync(file)&&fs.lstatSync(file).isFile()&&!fs.lstatSync(file).isSymbolicLink())fs.unlinkSync(file);
          }
          const exchange=path.join(root,'exchange');if(fs.existsSync(exchange)&&!fs.lstatSync(exchange).isSymbolicLink()&&fs.readdirSync(exchange).length===0)fs.rmdirSync(exchange);
          if(fs.readdirSync(root).length===0)fs.rmdirSync(root);
        }
        throw error;
      }
    },
    async finish(env,{check=()=>{},onProgress=()=>{},timeoutMs=90*60*1000}={}){
      authorize();const root=privateRoot(registry,env),plan=readJsonFile(path.join(root,'plan.json'));validatePlan(plan);
      if(plan.id!==env.id||plan.uuid!==env.vmUuid||env.windowsInstall?.profile!==WINDOWS_INSTALL_PROFILE)throw fail('INVALID_INSTALL_PLAN','自动安装身份不匹配');
      const keyFile=path.join(root,'client_ed25519'),knownHostsFile=path.join(root,'known_hosts');
      const deadline=now()+timeoutMs;let patch,desktop;let activationDisabled=false,nextActivation=now()+30000,nextLogonRecovery=0;
      while(now()<deadline){
        check();authorize();
        const stage=readWindowsInstallStage(backend.readBootLog?.(env),plan);
        if(stage?.stage==='failed')throw fail('WINDOWS_BOOTSTRAP_FAILED',`Windows 初始化中断（阶段 ${stage.failedStage||'initialize'}${Number.isInteger(stage.errorCode)?'，错误码 '+stage.errorCode:''}）；新系统盘已保留`);
        const progress={accounts:'正在创建桌面与管理账户','driver-before':'正在安装高清显示驱动','driver-after':'高清驱动安装完成，正在配置账户','lsa-before':'正在配置自动登录','lsa-after':'正在配置自动登录','dpapi-after':'正在配置桌面连接','desktop-task-before':'正在注册桌面服务','desktop-task-after':'正在注册后台服务','finalize-task-before':'正在注册后台服务','waiting-for-desktop':'等待首次桌面，随后自动配置后台连接','installing-openssh':'正在安装 OpenSSH 连接组件','connection-configured':'正在清理临时安装凭据','ready':'后台已就绪，正在核对桌面和文件读写','retry-pending':'Windows 组件配置暂未完成，正在等待自动重试'};
        onProgress(progress[stage?.stage]||'Windows 正在安装或初始化；自动配置驱动、普通账户和桌面连接');
        if(!activationDisabled&&now()>=nextActivation&&backend.activateInstallationBoot){
          const activation=await backend.activateInstallationBoot(env);
          activationDisabled=activation?.state==='disabled';nextActivation=now()+30000;
        }
        try{
          patch=await backend.attach(env,{guestOs:'windows',sshUser:plan.user,sshPort:env.sshPort,keyFile,knownHostsFile});
          if(patch.sshIdentity?.administrator!==false)throw fail('SSH_IDENTITY_MISMATCH','自动连接不能使用管理员账户');
          const r=await backend.exec({...env,...patch},WINDOWS_DESKTOP_COMMAND,{timeoutMs:20000});
          if(r.code!==0)throw fail('DESKTOP_NOT_READY','桌面仍在准备');
          let state;try{state=JSON.parse(r.stdout.replace(/^\uFEFF/,''));}catch{throw fail('DESKTOP_NOT_READY','桌面仍在准备');}
          if(now()>=nextLogonRecovery&&firstLogonRecoveryNeeded(registry.get(env.id),state,patch.sshIdentity,plan,stage)){
            check();authorize();nextLogonRecovery=now()+60000;
            const admin=await backend.attach(env,{guestOs:'windows',sshUser:plan.recoveryUser,sshPort:env.sshPort,keyFile,knownHostsFile});
            if(admin.sshIdentity?.administrator!==true||admin.sshIdentity.user?.toLowerCase()!==plan.recoveryUser)throw fail('ADMIN_NOT_READY','首次登录恢复需要已验证的 Guest 管理员');
            const fixed=windowsFirstLogonRecovery(plan);
            check();authorize();
            const recovered=await backend.exec({...env,...admin},fixed.command,{timeoutMs:45000,input:fixed.input});
            let proof;try{proof=JSON.parse(recovered.stdout?.replace(/^\uFEFF/,''));}catch{/* Fail closed below. */}
            if(recovered.code!==0||proof?.protocol!=='agentos-first-logon-v1'||proof.id!==plan.id||proof.uuid!==plan.uuid)throw fail('LOGON_RECOVERY_FAILED','自动登录恢复未通过验证，系统盘已保留');
            if(proof.decision==='logon-secret-missing')throw fail('LOGON_RECOVERY_FAILED','受保护的自动登录凭据缺失，未尝试空密码登录');
            if(proof.decision==='restart-scheduled')onProgress('首次更新已完成，正在自动重启并恢复桌面登录');
          }
          desktop=verifyWindowsDesktop(state,patch.sshIdentity,plan);break;
        }catch(error){
          if(!['SSH_NOT_READY','DESKTOP_NOT_READY','EXEC_TIMEOUT'].includes(error.code))throw error;
          await sleep(5000);
        }
      }
      if(!desktop)throw fail('WINDOWS_INSTALL_TIMEOUT','自动安装未在时限内完成。新系统盘已保留；打开桌面查看安装状态，可继续检查，无需重装');
      let guestAdmin=null;
      if(plan.fullControl===true){
        check();authorize();
        const elevated=await backend.attach(env,{guestOs:'windows',sshUser:plan.recoveryUser,sshPort:env.sshPort,keyFile,knownHostsFile});
        if(elevated.sshIdentity?.administrator!==true||elevated.sshIdentity.user?.toLowerCase()!==plan.recoveryUser)throw fail('ADMIN_NOT_READY','管理员控制通道未通过实际身份检查，未标记完成');
        guestAdmin={user:plan.recoveryUser,verified:true,sid:elevated.sshIdentity.sid};
      }
      check();authorize();onProgress('正在核对普通账户文件读写，并弹出私有安装光盘');
      const connected={...env,...patch};const marker=crypto.randomBytes(16).toString('hex');
      const probe=await backend.exec(connected,`$f=Join-Path $env:TEMP 'AgentOS-install-readback.txt'; [IO.File]::WriteAllText($f,${powershellLiteral(marker)}); [Console]::Write([IO.File]::ReadAllText($f)); Remove-Item -LiteralPath $f`,{timeoutMs:20000});
      if(probe.code!==0||probe.stdout.trim()!==marker)throw fail('INSTALL_READBACK_FAILED','普通账户文件读写未通过，未标记安装完成');
      const media=await backend.ejectInstallationMedia(env);
      if(media.installationMediaAttached!==false)throw fail('SETUP_MEDIA_ATTACHED','安装盘仍被占用，未开放自动执行');
      check();authorize();
      await registry.update(env.id,{...patch,...(guestAdmin?{guestAdmin}:{}),installationMediaAttached:false,setupMediaMounted:false,desktopState:'ready',windowsInstallState:'ready',windowsInstall:{...env.windowsInstall,state:'ready',completedAt:new Date().toISOString()},freshDisk:null});
      // Fixed owned files only. Preserve encrypted recovery and client identity.
      for(const name of ['setup.iso','guest_host_ed25519','guest_host_ed25519.pub']){const file=path.join(root,name);if(fs.existsSync(file)&&!fs.lstatSync(file).isSymbolicLink())fs.unlinkSync(file);}
      return {id:env.id,ready:true,desktop,user:plan.user,message:'Windows 已自动安装；高清桌面与后台使用同一普通账户，可以交给 Agent 使用'};
    }
  };
}
