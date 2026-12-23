import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';

const load=()=>import('../server/windows-install.js');
const plan={version:1,id:'win-auto-test',uuid:'8a399844-a2e6-4866-81c6-b3b217874a11',user:'agentos-lab',recoveryUser:'agentos-recovery',fullControl:true,imageIndex:1,locale:'zh-CN'};
const secrets={password:'Aa1-test&<secret',recoveryPassword:'Bb2-recovery&<secret'};
const temp=()=>fs.mkdtempSync(path.join(os.tmpdir(),'agentos-unattended-'));
export async function runWindowsInstallTests(test){
  await test('Windows desktop: CRLF LF CR and tabs use virtual keys while Chinese and surrogate pairs remain Unicode',async()=>{
    const r=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',path.resolve('test/windows-desktop-input.fixture.ps1'),'-Library',path.resolve('scripts/windows-desktop-session.ps1')],{encoding:'utf8',windowsHide:true});
    assert.equal(r.status,0,r.stdout+r.stderr);assert.match(r.stdout,/verified-unicode-enter-tab-events/);
  });
  await test('Windows automatic: offline SSH bundle has a pinned digest and rejects changed payloads',async()=>{
    const {readWindowsOpenSshInstaller}=await import('../server/windows-openssh.js');
    const payload=readWindowsOpenSshInstaller();assert.equal(payload.name,'OPENSSH.MSI');assert.ok(payload.content.length>1000000);
    assert.equal(crypto.createHash('sha256').update(payload.content).digest('hex'),'788d8643464a01eb63640a2fd746f9ed23d106b5a901a35f88dc8cd40e446ac9');
    const dir=temp();fs.writeFileSync(path.join(dir,'OpenSSH-Win64-v10.4.0.0.msi'),'changed');
    assert.throws(()=>readWindowsOpenSshInstaller(dir),{code:'OPENSSH_INSTALLER_INVALID'});
  });
  await test('Windows automatic: offline SSH preserves inbox, persists reboot and prevents uncertain/concurrent completion',async()=>{
    const script=fs.readFileSync('scripts/windows-openssh.ps1','utf8');
    assert.doesNotMatch(script,/Add-WindowsCapability|Invoke-WebRequest|DownloadFile/);
    const dir=temp();
    const r=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',path.resolve('test/windows-openssh.fixture.ps1'),'-Library',path.resolve('scripts/windows-openssh.ps1'),'-Root',dir],{encoding:'utf8',windowsHide:true});
    assert.equal(r.status,0,r.stdout+r.stderr);assert.match(r.stdout,/verified-offline-workflow/);
  });
  await test('Windows bootstrap: copied optical-media secrets retain ReadOnly and are still removed by the real cleanup command',async()=>{
    const dir=temp(),fixture=path.join(dir,'SECRETS.JSON'),literal=s=>"'"+s.replaceAll("'","''")+"'";
    fs.writeFileSync(fixture,'{"fixture":true}');
    const command=fs.readFileSync('scripts/windows-auto-setup.ps1','utf8').split(/\r?\n/).find(line=>/^\s*Remove-Item.*SECRETS.JSON/.test(line));assert.ok(command);
    const script=`$ErrorActionPreference='Stop';$private=${literal(dir)};$f=Join-Path $private 'SECRETS.JSON';[IO.File]::SetAttributes($f,[IO.FileAttributes]::ReadOnly);try{${command};if(Test-Path -LiteralPath $f){exit 2};Write-Output 'removed-readonly'}catch{Write-Output ('cleanup-error:'+($_.Exception.HResult));exit 1}finally{if(Test-Path -LiteralPath $f){Remove-Item -LiteralPath $f -Force}}`;
    const r=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],{encoding:'utf8',windowsHide:true});assert.equal(r.status,0,r.stdout+r.stderr);assert.match(r.stdout,/removed-readonly/);
  });
  await test('Windows bootstrap: serial stages are bound to the VM and never expose arbitrary log text',async()=>{
    const {readWindowsInstallStage}=await load();
    const line=v=>'AGENTOS_SETUP_V1 '+JSON.stringify({protocol:'agentos-setup-v1',...plan,stage:'driver-after',nativeExit:3010,...v})+'\r\n';
    assert.deepEqual(readWindowsInstallStage(line({}),plan),{stage:'driver-after',nativeExit:3010});
    assert.equal(readWindowsInstallStage(line({uuid:'other'}),plan),null);
    assert.equal(readWindowsInstallStage(line({id:'other'}),plan),null);
    assert.equal(readWindowsInstallStage(line({stage:'SECRET unknown stage'}),plan),null);
    assert.equal(readWindowsInstallStage('AGENTOS_SETUP_V1 {broken}\n',plan),null);
    assert.deepEqual(readWindowsInstallStage(line({stage:'failed',failedStage:'lsa-before',errorCode:-2146233087,message:'do not expose'}),plan),{stage:'failed',nativeExit:3010,failedStage:'lsa-before',errorCode:-2146233087});
  });
  await test('Windows bootstrap: real PowerShell records bounded failure stage and numeric codes without secrets',async()=>{
    const dir=temp(),literal=s=>"'"+s.replaceAll("'","''")+"'";
    const script=`$ErrorActionPreference='Stop';$t=$null;$e=$null;$ast=[Management.Automation.Language.Parser]::ParseFile(${literal(path.resolve('scripts/windows-auto-setup.ps1'))},[ref]$t,[ref]$e);foreach($n in @('Write-Json','Write-Stage')){$f=$ast.Find({param($a) $a -is [Management.Automation.Language.FunctionDefinitionAst] -and $a.Name -eq $n},$true);. ([scriptblock]::Create($f.Extent.Text))};function Protect-Path {};function Write-SerialStage($Json){$script:serial=$Json};$root=${literal(dir)};$uuid=${literal(plan.uuid)};$plan=@{id=${literal(plan.id)}};$lab=$null;$secrets=@{password='do-not-log'};Write-Stage 'driver-after' -NativeExit 3010;Write-Stage 'lsa-before';Write-Stage 'failed' -ErrorCode -2146233087;$v=Get-Content -LiteralPath (Join-Path $root 'setup-status.json') -Raw|ConvertFrom-Json;if($v.failedStage -ne 'lsa-before' -or $v.errorCode -ne -2146233087 -or $serial -match 'do-not-log'){exit 2};try{Write-Stage 'secret';exit 3}catch{<# expected invalid-stage rejection #>};Write-Output 'verified'`;
    const r=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],{encoding:'utf8',windowsHide:true});assert.equal(r.status,0,r.stderr);assert.match(r.stdout,/verified/);
  });
  await test('Windows specialize: actual XML command respects the documented 259-character limit',async()=>{
    const {buildWindowsInstallAnswer}=await load();
    const answer=buildWindowsInstallAnswer(plan,secrets);
    const xml=answer.match(/<RunSynchronousCommand[^>]*>[\s\S]*?<Path>([\s\S]*?)<\/Path>/)[1];
    const command=xml.replaceAll('&amp;','&').replaceAll('&lt;','<').replaceAll('&gt;','>').replaceAll('&quot;','"').replaceAll('&apos;',"'");
    assert.ok(command.length<=259,`Windows specialize Path is ${command.length} characters (maximum 259)`);
  });
  await test('Windows specialize: real PowerShell launcher only executes one matching CD, never a labeled hard disk',async()=>{
    const {buildWindowsInstallAnswer}=await load(),dir=temp(),marker=path.join(dir,'ran.txt');
    const literal=s=>"'"+s.replaceAll("'","''")+"'";
    fs.writeFileSync(path.join(dir,'BOOT.PS1'),`[IO.File]::WriteAllText(${literal(marker)},'ran')`);
    const xml=buildWindowsInstallAnswer(plan,secrets).match(/<RunSynchronousCommand[^>]*>[\s\S]*?<Path>([\s\S]*?)<\/Path>/)[1];
    const command=xml.replaceAll('&amp;','&').replaceAll('&lt;','<').replaceAll('&gt;','>').replaceAll('&quot;','"').replaceAll('&apos;',"'");
    const body=command.slice(command.indexOf('-Command "')+10,-1);
    const disk=t=>`[pscustomobject]@{DriveType=${t};VolumeName='AGENTOS_AUTO';DeviceID=${literal(dir)}}`;
    for(const [values,allowed] of [[disk(3),false],[[disk(5),disk(5)].join(';'),false],[disk(5),true]]){
      const script=`function Get-CimInstance {param($ClassName) ${values}}; ${body}`;
      const r=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],{encoding:'utf8',windowsHide:true});
      assert.equal(fs.existsSync(marker),allowed,r.stderr);assert.equal(r.status,allowed?0:1,r.stderr);
    }
  });
  await test('Windows media: official Enterprise evaluation needs no setup key; ordinary editions still require one',async()=>{
    const {validateWindowsImageInfo,buildWindowsInstallAnswer}=await load();
    const evaluation={edition:'EnterpriseEval',imageIndex:1,languages:['zh-CN'],defaultKey:null};
    assert.equal(validateWindowsImageInfo(evaluation,plan).productKey,undefined);
    assert.doesNotMatch(buildWindowsInstallAnswer(plan,{...secrets,...validateWindowsImageInfo(evaluation,plan)}),/<ProductKey>/);
    for(const invalid of [{...evaluation,edition:'Core'},{...evaluation,defaultKey:'broken'},{...evaluation,languages:['en-US']},{...evaluation,imageIndex:2}])assert.throws(()=>validateWindowsImageInfo(invalid,plan),{code:'WINDOWS_IMAGE_MISMATCH'});
  });
  await test('Windows automatic: matching media setup key is explicit; absent keys never emit an empty ProductKey',async()=>{
    const {buildWindowsInstallAnswer}=await load();
    assert.doesNotMatch(buildWindowsInstallAnswer(plan,secrets),/<ProductKey>/);
    assert.match(buildWindowsInstallAnswer(plan,{...secrets,productKey:'AAAAA-BBBBB-CCCCC-DDDDD-EEEEE'}),/<ProductKey><Key>AAAAA-BBBBB-CCCCC-DDDDD-EEEEE<\/Key>/);
    assert.throws(()=>buildWindowsInstallAnswer(plan,{...secrets,productKey:'broken'}));
  });
  await test('Windows image metadata: real read-only parser rejects malformed offsets, compressed XML and oversized resources',async()=>{
    const source=fs.readFileSync('scripts/windows-image-info.ps1','utf8').match(/Add-Type -TypeDefinition @'\r?\n([\s\S]*?)\r?\n'@/)[1];
    const dir=temp(),xml=Buffer.from('\uFEFF<WIM><IMAGE INDEX="1"><NAME>测试版本</NAME></IMAGE></WIM>','utf16le');
    const header=Buffer.alloc(208);header.write('MSWIM\0\0\0');header.writeUInt32LE(208,8);header.writeBigUInt64LE(BigInt(xml.length),72);header.writeBigUInt64LE(208n,80);header.writeBigUInt64LE(BigInt(xml.length),88);
    const good=path.join(dir,'good.esd');fs.writeFileSync(good,Buffer.concat([header,xml]));const invalid=[];
    for(const [name,mutate] of [['outside',h=>h.writeBigUInt64LE(99999n,80)],['compressed',h=>h[79]=4],['large',h=>h.writeBigUInt64LE(5n*1024n*1024n,72)],['signature',h=>h[0]=0]]){const h=Buffer.from(header);mutate(h);const f=path.join(dir,name+'.wim');fs.writeFileSync(f,Buffer.concat([h,xml]));invalid.push(f);}
    const literal=s=>"'"+s.replaceAll("'","''")+"'";
    const script="$ErrorActionPreference='Stop'; Add-Type -TypeDefinition @'\n"+source+"\n'@\n[xml]$x=[AgentOSWimInfo]::Read("+literal(good)+");if($x.WIM.IMAGE.INDEX -ne '1'){exit 2};foreach($f in @("+invalid.map(literal).join(',')+")){try{[AgentOSWimInfo]::Read($f)|Out-Null;exit 3}catch{<# expected malformed-resource rejection #>}};Write-Output 'verified'";
    const r=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],{encoding:'utf8',windowsHide:true});assert.equal(r.status,0,r.stderr);assert.match(r.stdout,/verified/);
  });
  await test('Windows automatic: real ISO/XML binds fresh disk, account and edition without hardware bypass',async()=>{
    const m=await load();const media=m.buildWindowsInstallMedia(plan,{...secrets,clientPublic:'ssh-ed25519 AAAA client',hostPublic:'ssh-ed25519 BBBB host',hostPrivate:'PRIVATE TEST KEY'});
    const file=path.join(temp(),'auto.iso');fs.writeFileSync(file,media.iso);
    const read=name=>{const r=spawnSync('tar',['-xOf',file,name],{windowsHide:true,maxBuffer:16*1024*1024});assert.equal(r.status,0,r.error?.message||String(r.stderr));return r.stdout;};
    const xml=read('AUTOUNATTEND.XML').toString();assert.match(xml,/<AcceptEula>true/);assert.match(xml,/<WillWipeDisk>true/);assert.match(xml,/<DiskID>0/);assert.match(xml,/<PartitionID>3/);
    assert.match(xml,/<Key>\/IMAGE\/INDEX<\/Key><Value>1<\/Value>/);assert.match(xml,/<Username>agentos-lab/);assert.match(xml,/<HorizontalResolution>1920/);
    assert.match(xml,/Aa1-test&amp;&lt;secret/);assert.doesNotMatch(xml,/SkipMachineOOBE|BypassTPM|LabConfig|DisableAntiSpyware/);
    assert.deepEqual(JSON.parse(read('PLAN.JSON')),plan);assert.equal(read('SETUP.PS1').subarray(0,3).toString('hex'),'efbbbf');
    assert.equal(read('SSH.PS1').subarray(0,3).toString('hex'),'efbbbf');
    assert.equal(crypto.createHash('sha256').update(read('OPENSSH.MSI')).digest('hex'),'788d8643464a01eb63640a2fd746f9ed23d106b5a901a35f88dc8cd40e446ac9');
    const bootstrap=read('BOOT.PS1');assert.equal(bootstrap.subarray(0,3).toString('hex'),'efbbbf');assert.ok(bootstrap.toString().includes(plan.uuid));
    const syntax="$t=$null;$e=$null;[Management.Automation.Language.Parser]::ParseInput([Console]::In.ReadToEnd(),[ref]$t,[ref]$e)|Out-Null;if($e.Count){exit 1}";
    const checkedBootstrap=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',syntax],{input:bootstrap.toString('utf8'),encoding:'utf8',windowsHide:true});assert.equal(checkedBootstrap.status,0,checkedBootstrap.stderr);
    const parsed=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command','[xml]$x=[Console]::In.ReadToEnd(); if ($x.unattend.settings.Count -ne 3) {exit 2}'],{input:xml,encoding:'utf8',windowsHide:true});assert.equal(parsed.status,0,parsed.stderr);
    assert.equal(media.profile,'windows-unattended-v1');assert.equal(media.sha256,crypto.createHash('sha256').update(media.iso).digest('hex'));
    for(const bad of [{...plan,id:'../old'},{...plan,uuid:'wrong'},{...plan,imageIndex:0},{...plan,locale:'en-US</x>'},{...plan,user:'Administrator'}])assert.throws(()=>m.buildWindowsInstallAnswer(bad,secrets));
  });
  await test('Windows automatic: an existing/started/tampered disk cannot be selected for repartitioning',async()=>{
    const m=await load();const root=temp(),diskFile=path.join(root,'new.qcow2');fs.writeFileSync(diskFile,'blank new disk');
    const freshDisk={uuid:plan.uuid,sha256:crypto.createHash('sha256').update(fs.readFileSync(diskFile)).digest('hex')};
    const env={id:plan.id,backend:'qemu',kind:'guided',image:'qemu-windows-11-eval',runtime:'wsl-standard',status:'created',diskFile,freshDisk};
    m.assertFreshWindowsDisk(env);
    for(const patch of [{freshDisk:null},{status:'running'},{pid:123},{managedOwner:{namespace:'core'}},{image:'qemu-debian-12'}])assert.throws(()=>m.assertFreshWindowsDisk({...env,...patch}));
    fs.appendFileSync(diskFile,'used');assert.throws(()=>m.assertFreshWindowsDisk(env));
  });
  await test('Windows automatic: desktop must match SSH identity and a live ordinary console session',async()=>{
    const m=await load();const identity={user:plan.user,sid:'S-1-5-21-1-2-3-1001',administrator:false};
    const state={protocol:'agentos-windows-ready-v1',id:plan.id,uuid:plan.uuid,user:plan.user,sid:identity.sid,administrator:false,setupComplete:true,credentialsCleaned:true,sessionId:1,activeSessionId:1,sessionLive:true,desktopReady:true,inputDesktopReady:true,width:1920,height:1080};
    assert.equal(m.verifyWindowsDesktop(state,identity,plan).ready,true);
    for(const patch of [{user:'other'},{sid:'S-1-5-21-2'},{administrator:true},{sessionId:0},{activeSessionId:2},{sessionLive:false},{credentialsCleaned:false},{setupComplete:false},{uuid:'other'}])assert.throws(()=>m.verifyWindowsDesktop({...state,...patch},identity,plan));
  });
  await test('Windows automatic: PowerShell helpers parse before they are packaged',async()=>{
    const dir=path.resolve('scripts');const script='$failed=$false; Get-ChildItem -LiteralPath $args[0] -Filter "windows-*.ps1" | ForEach-Object { $e=$null; $t=$null; [Management.Automation.Language.Parser]::ParseFile($_.FullName,[ref]$t,[ref]$e) | Out-Null; if($e.Count){$e | ForEach-Object {Write-Output $_.Message};$failed=$true} }; if($failed){exit 1}';
    const command=script.replace('$args[0]',"'"+dir.replaceAll("'","''")+"'");const r=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(command,'utf16le').toString('base64')],{windowsHide:true,encoding:'utf8'});assert.equal(r.status,0,r.error?.message||r.stdout+r.stderr);
    for(const file of ['windows-auto-setup.ps1','windows-desktop-session.ps1','windows-logon-recovery.ps1']){
      const source=fs.readFileSync(path.join(dir,file),'utf8').match(/Add-Type -TypeDefinition @'\r?\n([\s\S]*?)\r?\n'@/)[1];
      const compile="Add-Type -TypeDefinition ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('"+Buffer.from(source).toString('base64')+"'))) -ErrorAction Stop";
      const checked=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(compile,'utf16le').toString('base64')],{encoding:'utf8',windowsHide:true});assert.equal(checked.status,0,checked.error?.message||checked.stdout+checked.stderr);
    }
  });
  await test('Windows desktop: task host compiles as a GUI subsystem without a terminal window',async()=>{
    const dir=temp(),file=path.join(dir,'desktop-host.exe'),literal=s=>"'"+s.replaceAll("'","''")+"'";
    const script=`$ErrorActionPreference='Stop';Add-Type -Path ${literal(path.resolve('scripts/windows-desktop-host.cs'))} -OutputAssembly ${literal(file)} -OutputType WindowsApplication`;
    const r=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],{encoding:'utf8',windowsHide:true});assert.equal(r.status,0,r.stdout+r.stderr);
    const pe=fs.readFileSync(file),header=pe.readUInt32LE(0x3c);assert.equal(pe.readUInt16LE(header+24+68),2,'Must be Windows GUI, not console subsystem');
    const setup=fs.readFileSync('scripts/windows-auto-setup.ps1','utf8');assert.match(setup,/New-ScheduledTaskAction -Execute \$desktopHost/);assert.match(setup,/RealTimeIsUniversal -PropertyType DWord -Value 1/);
  });
  await test('Windows automatic: real key generation, DPAPI vault and media tamper detection leave no public password',async()=>{
    if(process.platform!=='win32')return;
    const m=await load(),{createRegistry}=await import('../server/registry.js');const home=temp(),registry=createRegistry({home});registry.init();
    const diskFile=path.join(home,'disks','auto.qcow2');fs.writeFileSync(diskFile,'new empty disk');
    const env=await registry.create({backend:'qemu',kind:'guided',image:'qemu-windows-11-eval',runtime:'wsl-standard',smp:6,status:'created',diskFile,freshDisk:{uuid:plan.uuid,sha256:crypto.createHash('sha256').update(fs.readFileSync(diskFile)).digest('hex')}});
    const {run}=await import('../server/util.js');
    const service=m.createWindowsInstallService({registry,inspectMediaImpl:async()=>({imageIndex:1,languages:["zh-CN"],defaultKey:"AAAAA-BBBBB-CCCCC-DDDDD-EEEEE"}),backend:{},canManage:()=>true,runImpl:async(args,options)=>{const r=await run(args,options);if(r.code!==0){const redact=s=>String(s).replace(/(?:Aa1!|Bb2!)[A-Za-z0-9_-]+/g,'[redacted]');throw Error(path.basename(args[0])+': '+redact(r.stderr||r.stdout));}return r;}});
    const prepared=await service.prepare(env,{imageIndex:1,locale:'zh-CN'});assert.equal(prepared.state,'prepared');const updated=registry.get(env.id);
    assert.equal(updated.networkMode,'isolated');assert.equal(updated.freshDisk,null);assert.equal(updated.smp,6);
    const privateDir=path.join(home,'private-windows',env.id);const read=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',path.resolve('scripts/windows-private-store.ps1'),'-Directory',privateDir,'-Action','Inspect'],{encoding:'utf8',windowsHide:true});assert.equal(read.status,0,read.stderr);
    assert.equal(JSON.parse(read.stdout).user,'agentos-lab');assert.doesNotMatch(JSON.stringify(prepared)+JSON.stringify(updated)+read.stdout,/password|PRIVATE KEY/i);
    const file=m.verifyWindowsInstallMedia(registry,updated);fs.appendFileSync(file,'tampered');assert.throws(()=>m.verifyWindowsInstallMedia(registry,updated),{code:'INSTALL_MEDIA_INVALID'});
    await assert.rejects(()=>service.prepare(updated),{code:'FRESH_DISK_REQUIRED'});
  });
  await test('Windows automatic: Owner installer prepares before boot and waits for verified desktop',async()=>{
    const {createInstallService}=await import('../server/setup.js');const calls=[];
    const service=createInstallService({canManage:()=>true,detectImpl:async()=>({qemu:{available:true}}),catalogLoader:()=>({entries:[{id:'qemu-windows-11-eval',backend:'qemu',kind:'guided',os:'windows'}]}),windowsInstallService:{environment:id=>({id}),async prepare(env,options){calls.push('prepare');assert.equal(options.locale,'en-US');},async finish(env){calls.push('finish');return {ready:true,message:'verified ordinary desktop'};}},tools:{async call(name){calls.push(name);return {content:[{text:JSON.stringify(name==='agentos_env_create'?{env:{id:'new-windows'}}:{result:{}})}]};}}});
    service.start({catalogId:'qemu-windows-11-eval',isoPath:'C:\\Windows.iso',windowsAutomatic:true,windowsImageIndex:2,windowsLocale:'en-US',confirm:true});await service.wait();
    assert.equal(service.status().status,'ready');assert.deepEqual(calls,['agentos_env_create','prepare','agentos_env_start','finish']);assert.equal(service.status().message,'verified ordinary desktop');
  });
  await test('Windows automatic: cancellation before boot preserves newly created disk',async()=>{
    const {createInstallService}=await import('../server/setup.js');const calls=[];let cancel;
    const service=createInstallService({canManage:()=>true,detectImpl:async()=>({qemu:{available:true}}),catalogLoader:()=>({entries:[{id:'qemu-windows-11-eval',backend:'qemu',kind:'guided',os:'windows'}]}),windowsInstallService:{async prepare(){cancel();}},tools:{async call(name){calls.push(name);return {content:[{text:JSON.stringify({env:{id:'new-windows'}})}]};}}});cancel=()=>service.cancel();
    service.start({catalogId:'qemu-windows-11-eval',isoPath:'C:\\Windows.iso',windowsAutomatic:true,confirm:true});await service.wait();assert.deepEqual(calls,['agentos_env_create']);assert.notEqual(service.status().status,'ready');
  });
  async function finishFixture(overrides={}){
    const m=await load(),{createRegistry}=await import('../server/registry.js');const registry=createRegistry({home:temp()});registry.init();
    const env=await registry.create({backend:'qemu',kind:'guided',status:'running',guestOs:'windows',image:'qemu-windows-11-eval',sshPort:23456,vmUuid:plan.uuid,windowsInstall:{profile:m.WINDOWS_INSTALL_PROFILE,state:'prepared'}});
    const privateDir=path.join(registry.home,'private-windows',env.id);fs.mkdirSync(privateDir,{recursive:true});fs.writeFileSync(path.join(privateDir,'plan.json'),JSON.stringify({...plan,id:env.id}));
    for(const name of ['setup.iso','guest_host_ed25519','guest_host_ed25519.pub','client_ed25519','credentials.dpapi'])fs.writeFileSync(path.join(privateDir,name),'owned test material');
    const identity={user:plan.user,sid:'S-1-5-21-1-2-3-1001',administrator:false};
    const state={protocol:'agentos-windows-ready-v1',id:env.id,uuid:plan.uuid,user:plan.user,sid:identity.sid,administrator:false,setupComplete:true,credentialsCleaned:true,sessionId:1,activeSessionId:1,sessionLive:true,desktopReady:true,inputDesktopReady:true,width:1920,height:1080};
    const calls=[];let ticks=0;
    const backend={async attach(env,options){calls.push('attach');return {sshReady:true,sshIdentity:options.sshUser===plan.recoveryUser?{user:plan.recoveryUser,sid:'S-1-5-21-1-2-3-1002',administrator:true}:identity};},async exec(env,command){calls.push('exec');if(command===m.WINDOWS_DESKTOP_COMMAND)return {code:0,stdout:JSON.stringify(state)};return {code:0,stdout:command.match(/WriteAllText\(\$f,'([a-f0-9]+)'/)[1]};},async ejectInstallationMedia(){calls.push('eject');return {installationMediaAttached:false};},...overrides};
    const service=m.createWindowsInstallService({registry,inspectMediaImpl:async()=>({imageIndex:1,languages:["zh-CN"],defaultKey:"AAAAA-BBBBB-CCCCC-DDDDD-EEEEE"}),backend,canManage:()=>true,now:()=>ticks,sleep:async()=>{ticks+=5000;}});
    return {m,env,registry,privateDir,state,calls,service,backend};
  }
  await test('Windows automatic: readiness requires readback and eject, then removes only transient private media',async()=>{
    const f=await finishFixture();const result=await f.service.finish(f.env,{timeoutMs:10000});assert.equal(result.ready,true);assert.deepEqual(f.calls,['attach','exec','attach','exec','eject']);assert.equal(f.registry.get(f.env.id).guestAdmin.verified,true);
    const record=f.registry.get(f.env.id);assert.equal(record.sshReady,true);assert.equal(record.installationMediaAttached,false);assert.equal(record.windowsInstall.state,'ready');
    assert.equal(fs.existsSync(path.join(f.privateDir,'setup.iso')),false);assert.equal(fs.existsSync(path.join(f.privateDir,'client_ed25519')),true);assert.equal(fs.existsSync(path.join(f.privateDir,'credentials.dpapi')),true);
  });
  await test('Windows automatic: first-logon recovery preserves existing sessions, setup and one-shot state',async()=>{
    const dir=path.resolve('scripts/windows-logon-recovery.ps1'),literal=s=>"'"+s.replaceAll("'","''")+"'";
    const command=`$ErrorActionPreference='Stop';$t=$null;$e=$null;$ast=[Management.Automation.Language.Parser]::ParseFile(${literal(dir)},[ref]$t,[ref]$e);$f=$ast.Find({param($a) $a -is [Management.Automation.Language.FunctionDefinitionAst] -and $a.Name -eq 'Get-AgentOSLogonDecision'},$true);. ([scriptblock]::Create($f.Extent.Text));$base=@{setupActive=$false;consoleUser=$null;explorerCount=0;settingsValid=$false;attempted=$false;secretPresent=$true};if((Get-AgentOSLogonDecision $base) -ne 'restore-first-logon'){exit 2};foreach($case in @(@{key='setupActive';value=$true;want='setup-active'},@{key='consoleUser';value='LAB\\agentos-lab';want='session-preserved'},@{key='explorerCount';value=1;want='session-preserved'},@{key='settingsValid';value=$true;want='configured'},@{key='attempted';value=$true;want='recovery-already-attempted'},@{key='secretPresent';value=$false;want='logon-secret-missing'})){$s=$base.Clone();$s[$case.key]=$case.value;if((Get-AgentOSLogonDecision $s) -ne $case.want){throw $case.want}};Write-Output 'preserved'`;
    const r=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(command,'utf16le').toString('base64')],{encoding:'utf8',windowsHide:true});assert.equal(r.status,0,r.stdout+r.stderr);assert.match(r.stdout,/preserved/);
  });
  await test('Windows automatic: stale first desktop triggers bound administrator recovery then full readiness checks',async()=>{
    const f=await finishFixture();f.state.sessionLive=false;let recoveries=0;
    f.backend.readBootLog=()=> 'AGENTOS_SETUP_V1 '+JSON.stringify({protocol:'agentos-setup-v1',id:f.env.id,uuid:plan.uuid,stage:'ready'});
    const original=f.backend.exec;
    f.backend.exec=async(e,c,o)=>{
      if(c.includes('-Repair')){
        recoveries++;assert.equal(e.sshIdentity.administrator,true);assert.ok(c.length<1000);assert.ok(c.includes(f.env.id)&&c.includes(plan.uuid));const script=Buffer.from(o.input.trim(),'base64').toString();assert.match(script,/LsaRetrievePrivateData/);assert.match(script,/FileShare\]::None/);assert.ok(o.input.endsWith('\n'));
        f.state.sessionLive=true;
        return {code:0,stdout:JSON.stringify({protocol:'agentos-first-logon-v1',id:f.env.id,uuid:plan.uuid,decision:'restart-scheduled'})};
      }
      return original(e,c,o);
    };
    const r=await f.service.finish(f.env,{timeoutMs:10000});assert.equal(r.ready,true);assert.equal(recoveries,1);assert.equal(f.registry.get(f.env.id).windowsInstall.state,'ready');assert.ok(f.calls.includes('eject'));
  });
  await test('Windows automatic: logon recovery never runs for live/foreign/unverified or delivered desktops',async()=>{
    for(const issue of ['live','foreign','sid','incomplete','delivered','admin']){
      const f=await finishFixture();f.state.sessionLive=false;f.state.inputDesktopReady=false;
      f.backend.readBootLog=()=> 'AGENTOS_SETUP_V1 '+JSON.stringify({protocol:'agentos-setup-v1',id:f.env.id,uuid:plan.uuid,stage:'ready'});
      if(issue==='live')f.state.sessionLive=true;
      if(issue==='foreign')f.state.uuid='other';
      if(issue==='sid')f.state.sid='S-1-5-21-other';
      if(issue==='incomplete')f.state.credentialsCleaned=false;
      if(issue==='delivered'){f.env.windowsInstall.state='ready';await f.registry.update(f.env.id,{windowsInstall:f.env.windowsInstall});}
      if(issue==='admin'){const attach=f.backend.attach;f.backend.attach=async(e,o)=>o.sshUser===plan.recoveryUser?{sshIdentity:{user:plan.recoveryUser,administrator:false}}:attach(e,o);}
      const exec=f.backend.exec;let recoveries=0;f.backend.exec=async(e,c,o)=>{if(c.includes('-Repair')){recoveries++;throw Error('Must not recover');}return exec(e,c,o);};
      await assert.rejects(()=>f.service.finish(f.env,{timeoutMs:10000}));assert.equal(recoveries,0,issue);
    }
  });
  await test('Windows automatic: cancellation during admin attach prevents first-logon restart',async()=>{
    const f=await finishFixture();f.state.sessionLive=false;let cancelled=false,recoveries=0;
    f.backend.readBootLog=()=> 'AGENTOS_SETUP_V1 '+JSON.stringify({protocol:'agentos-setup-v1',id:f.env.id,uuid:plan.uuid,stage:'ready'});
    const attach=f.backend.attach;f.backend.attach=async(e,o)=>{const r=await attach(e,o);if(o.sshUser===plan.recoveryUser)cancelled=true;return r;};
    const exec=f.backend.exec;f.backend.exec=async(e,c,o)=>{if(c.includes('-Repair'))recoveries++;return exec(e,c,o);};
    await assert.rejects(()=>f.service.finish(f.env,{timeoutMs:10000,check(){if(cancelled)throw Error('cancelled');}}),/cancelled/);assert.equal(recoveries,0);
  });
  await test('Windows automatic: interrupted restart retains resumable same-boot receipt',async()=>{
    const literal=s=>"'"+s.replaceAll("'","''")+"'",dir=temp();
    const command=`$ErrorActionPreference='Stop';$t=$null;$e=$null;$ast=[Management.Automation.Language.Parser]::ParseFile(${literal(path.resolve('scripts/windows-logon-recovery.ps1'))},[ref]$t,[ref]$e);foreach($n in @('Get-AgentOSLogonDecision','Write-AgentOSLogonRecoveryState','Invoke-AgentOSFirstLogonRecovery')){$f=$ast.Find({param($a) $a -is [Management.Automation.Language.FunctionDefinitionAst] -and $a.Name -eq $n},$true);. ([scriptblock]::Create($f.Extent.Text))};function Set-ItemProperty{};function Remove-ItemProperty{};function Start-AgentOSFirstLogonRestart{throw 'injected restart failure'};$marker=${literal(path.join(dir,'receipt.json'))};try{Invoke-AgentOSFirstLogonRecovery $marker 'boot1' 'id' 'uuid' 'fixture';exit 2}catch{if($_.Exception.Message -ne 'injected restart failure'){throw}};$p=Get-Content $marker -Raw|ConvertFrom-Json;if($p.phase -ne 'pending' -or $p.boot -ne 'boot1'){exit 3};$s=@{attempted=$true;settingsValid=$true;pending=$true;secretPresent=$true};if((Get-AgentOSLogonDecision $s) -ne 'restore-first-logon'){exit 4};function Start-AgentOSFirstLogonRestart{};Invoke-AgentOSFirstLogonRecovery $marker 'boot1' 'id' 'uuid' 'fixture';$p=Get-Content $marker -Raw|ConvertFrom-Json;if($p.phase -ne 'scheduled'){exit 5};$s.pending=$false;if((Get-AgentOSLogonDecision $s) -ne 'configured'){exit 6};Write-Output 'resumed'`;
    const r=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(command,'utf16le').toString('base64')],{encoding:'utf8',windowsHide:true});assert.equal(r.status,0,r.stdout+r.stderr);assert.match(r.stdout,/resumed/);
  });
  await test('Windows bootstrap: bound early failure stops waiting without pretending SSH or desktop is ready',async()=>{
    const f=await finishFixture();
    f.backend.readBootLog=()=> 'AGENTOS_SETUP_V1 '+JSON.stringify({protocol:'agentos-setup-v1',id:f.env.id,uuid:plan.uuid,stage:'failed',failedStage:'desktop-task-before',errorCode:-2147024891})+'\n';
    await assert.rejects(()=>f.service.finish(f.env,{timeoutMs:10000}),{code:'WINDOWS_BOOTSTRAP_FAILED'});
    assert.deepEqual(f.calls,[]);assert.equal(f.registry.get(f.env.id).windowsInstall.state,'prepared');assert.equal(fs.existsSync(path.join(f.privateDir,'setup.iso')),true);
  });
  await test('Windows automatic: wrong desktop, admin SSH, failed readback and locked media never become ready',async()=>{
    for(const issue of ['desktop','locked','admin','readback','media']){
      const f=await finishFixture();
      if(issue==='desktop')f.state.activeSessionId=2;
      if(issue==='locked')f.state.inputDesktopReady=false;
      if(issue==='admin')f.backend.attach=async()=>({sshReady:true,sshIdentity:{administrator:true}});
      if(issue==='readback'){const original=f.backend.exec;f.backend.exec=async(e,c)=>c===f.m.WINDOWS_DESKTOP_COMMAND?original(e,c):{code:0,stdout:'wrong'};}
      if(issue==='media')f.backend.ejectInstallationMedia=async()=>({installationMediaAttached:true});
      await assert.rejects(()=>f.service.finish(f.env,{timeoutMs:10000}));assert.notEqual(f.registry.get(f.env.id).windowsInstall.state,'ready');assert.notEqual(f.registry.get(f.env.id).sshReady,true);assert.equal(fs.existsSync(path.join(f.privateDir,'setup.iso')),true);
    }
  });
  await test('Windows automatic: continuing a job uses the original disk without prepare/create',async()=>{
    const {createInstallService}=await import('../server/setup.js');const calls=[];const env={id:'existing-new',windowsInstall:{profile:'windows-unattended-v1',state:'prepared'}};
    const service=createInstallService({canManage:()=>true,windowsInstallService:{environment:()=>env,async prepare(){throw Error('must not repartition');},async finish(){calls.push('finish');return {ready:true,message:'ready'};}},tools:{async call(name){calls.push(name);return {content:[{text:'{"result":{}}'}]};}}});
    service.resume({id:env.id,confirm:true});await service.wait();assert.equal(service.status().status,'ready');assert.deepEqual(calls,['agentos_env_start','finish']);
  });
  await test('Windows automatic: failure after vault or media creation rolls back only invocation-owned material and permits retry',async()=>{
    const m=await load(),{createRegistry}=await import('../server/registry.js'),{run}=await import('../server/util.js');
    for(const point of ['vault','media']){
      const registry=createRegistry({home:temp()});registry.init();const diskFile=path.join(registry.home,'blank.qcow2');fs.writeFileSync(diskFile,'fresh');
      const env=await registry.create({backend:'qemu',kind:'guided',image:'qemu-windows-11-eval',runtime:'wsl-standard',status:'created',diskFile,freshDisk:{uuid:plan.uuid,sha256:crypto.createHash('sha256').update(fs.readFileSync(diskFile)).digest('hex')}});
      const original=registry.update.bind(registry);if(point==='media')registry.update=async()=>{throw Error('injected persistence failure');};
      const service=m.createWindowsInstallService({registry,inspectMediaImpl:async()=>({imageIndex:1,languages:["zh-CN"],defaultKey:"AAAAA-BBBBB-CCCCC-DDDDD-EEEEE"}),backend:{},canManage:()=>true,runImpl:async(argv,options)=>point==='vault'&&argv.includes('-t')?{code:1,stderr:'injected key failure'}:run(argv,options)});
      await assert.rejects(()=>service.prepare(env));const root=path.join(registry.home,'private-windows',env.id);assert.equal(fs.existsSync(root),false);assert.equal(fs.readFileSync(diskFile,'utf8'),'fresh');
      registry.update=original;await m.createWindowsInstallService({registry,inspectMediaImpl:async()=>({imageIndex:1,languages:["zh-CN"],defaultKey:"AAAAA-BBBBB-CCCCC-DDDDD-EEEEE"}),backend:{},canManage:()=>true}).prepare(env);assert.equal(registry.get(env.id).windowsInstallState,'prepared');m.privateWindowsCleanup(registry,registry.get(env.id))();
    }
  });
  await test('Windows automatic: private cleanup is UUID-bound and preserves unrelated files',async()=>{
    const f=await finishFixture();const cleanup=f.m.privateWindowsCleanup;
    fs.writeFileSync(path.join(f.privateDir,'keep.txt'),'user content');
    const env={...f.env,keyFile:path.join(f.privateDir,'client_ed25519')};
    assert.throws(()=>cleanup(f.registry,{...env,keyFile:path.join(f.registry.home,'unrelated-secret')}));
    assert.throws(()=>cleanup(f.registry,{...env,vmUuid:'00000000-0000-4000-8000-000000000001'}));
    assert.equal(fs.existsSync(env.keyFile),true);
    cleanup(f.registry,env)();assert.equal(fs.existsSync(env.keyFile),false);assert.equal(fs.readFileSync(path.join(f.privateDir,'keep.txt'),'utf8'),'user content');
  });
}
if(import.meta.url===pathToFileURL(process.argv[1]||'').href){let failed=0;await runWindowsInstallTests(async(name,fn)=>{try{await fn();console.log('PASS',name);}catch(e){failed++;console.error('FAIL',name,e.message);}});process.exitCode=failed?1:0;}
