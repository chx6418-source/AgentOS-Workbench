import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
export async function runWindowsDisplayTests(test){
  await test('Windows new install: both catalog versions get QXL and verified automatic driver media before startup',async()=>{
    if(process.platform!=='win32')return;
    const {createRegistry}=await import('../server/registry.js');const {createTools}=await import('../server/tools.js');
    for(const id of ['qemu-windows-11-eval','qemu-windows-10-eval']){
      const home=fs.mkdtempSync(path.join(os.tmpdir(),'agentos-new-win-'));const registry=createRegistry({home});registry.init();
      fs.writeFileSync(path.join(home,'windows11-host.json'),JSON.stringify({distro:'agentos-qemu-host-test',ownerToken:'a'.repeat(64)}));
      const iso=path.join(home,'original.iso');fs.writeFileSync(iso,'keep original');
      const tools=createTools({registry,catalog:{entries:[{id,backend:'qemu',kind:'guided',arch:'x86_64',os:'windows'}]},detectImpl:async()=>({}),whichImpl:s=>s,spawnDetached(){throw Error('creation must not start Guest');},
        runOkImpl:async args=>{assert.equal(args[0],'qemu-img');fs.writeFileSync(args[4],'owned blank disk');return {code:0};},
        runImpl:async(argv,options)=>({code:0,stdout:JSON.stringify({ok:true,result:argv.at(-1)==='probe'?{available:true,qxl:true}:{prepared:true}})})});
      const result=JSON.parse((await tools.call('agentos_env_create',{backend:'qemu',catalogId:id,isoPath:iso})).content[0].text);
      assert.equal(result.env?.graphics,'qxl',JSON.stringify(result));assert.equal(result.env.smp,4);assert.equal(result.env.memMb,4096);
      assert.equal(result.env.displayMode,'tigervnc');assert.equal(result.env.windowsDisplayProfile,'qxl-fullhd-v1');assert.equal(result.env.runtime,'wsl-standard');
      assert.equal(fs.existsSync(result.env.displayDriverIso),true);assert.equal(fs.readFileSync(iso,'utf8'),'keep original');
    }
  });
  await test('Windows display lifecycle: separate readonly nonbootable CD is omitted once installer is detached',async()=>{
    const {buildWindows11Args}=await import('../server/windows11.js');
    const config={id:'win11-new',diskFile:'/owned/disk.qcow2',isoFile:'/owned/Windows.iso',driverIsoFile:'/owned/auto,display.iso',metaDir:'/owned/meta',sshPort:23456,graphics:'qxl'};
    const args=buildWindows11Args(config);
    assert.ok(args.includes('file=/owned/auto,,display.iso,format=raw,media=cdrom,readonly=on,if=none,id=displaydrivers'));
    assert.ok(args.includes('ide-cd,drive=displaydrivers,bus=ide.2'));assert.equal(args.some(a=>a.includes('displaydrivers')&&a.includes('bootindex')),false);
    assert.equal(buildWindows11Args({...config,installationMediaAttached:false}).some(a=>a.includes('displaydrivers')),false);
  });
  await test('Windows new profile: missing automatic driver CD refuses startup before any QEMU runner call',async()=>{
    const {createWindows11Runtime}=await import('../server/windows11.js');const home=fs.mkdtempSync(path.join(os.tmpdir(),'agentos-missing-cd-'));
    fs.writeFileSync(path.join(home,'windows11-host.json'),JSON.stringify({distro:'agentos-qemu-host-test',ownerToken:'a'.repeat(64)}));let invoked=false;
    const runtime=createWindows11Runtime({registry:{home},whichImpl:s=>s,runImpl:async()=>{invoked=true;return {code:0,stdout:JSON.stringify({ok:true,result:{status:'running'}})};}});
    await assert.rejects(()=>runtime.start({id:'win11-new',windowsDisplayProfile:'qxl-fullhd-v1',graphics:'qxl',diskFile:path.join(home,'disk.qcow2'),isoFile:path.join(home,'Windows.iso'),sshPort:23456,memMb:4096}),{code:'DISPLAY_MEDIA_INVALID'});
    assert.equal(invoked,false);
  });
  await test('Windows display CD: Windows reader finds full answer filename and exact binary driver bytes',async()=>{
    const {buildSeedIso}=await import('../server/backends/iso9660.js');
    const bytes=Buffer.from([0,255,128,13,10,0,254]);
    const iso=buildSeedIso({longNames:true,files:[{name:'Autounattend.xml',content:'<unattend/>'},{name:'qxldod.sys',content:bytes}]});
    const home=fs.mkdtempSync(path.join(os.tmpdir(),'agentos-display-iso-'));const file=path.join(home,'test.iso');fs.writeFileSync(file,iso);
    const read=name=>spawnSync('tar',['-xOf',file,name],{windowsHide:true});
    const answer=read('AUTOUNATTEND.XML');assert.equal(answer.status,0,String(answer.stderr));assert.equal(String(answer.stdout),'<unattend/>');
    assert.deepEqual(read('QXLDOD.SYS').stdout,bytes);
  });
  await test('Windows display CD: pinned drivers and Setup answer file need no account or disk automation',async()=>{
    const {buildWindowsDisplayMedia}=await import('../server/windows-display.js');
    const result=buildWindowsDisplayMedia();assert.ok(Buffer.isBuffer(result.iso));
    const home=fs.mkdtempSync(path.join(os.tmpdir(),'agentos-display-media-'));const file=path.join(home,'drivers.iso');fs.writeFileSync(file,result.iso);
    const answer=spawnSync('tar',['-xOf',file,'AUTOUNATTEND.XML'],{encoding:'utf8',windowsHide:true});
    assert.equal(answer.status,0,answer.stderr);
    assert.match(answer.stdout,/Microsoft-Windows-PnpCustomizationsWinPE/);
    assert.match(answer.stdout,/<UseConfigurationSet>true<\/UseConfigurationSet>/);
    assert.match(answer.stdout,/<ProductKey><WillShowUI>Always<\/WillShowUI><\/ProductKey>/,'partial answer file must keep edition/key UI available');
    assert.match(answer.stdout,/<Path>%configsetroot%<\/Path>/);
    assert.match(answer.stdout,/<HorizontalResolution>1920<\/HorizontalResolution>/);
    assert.match(answer.stdout,/<VerticalResolution>1080<\/VerticalResolution>/);
    assert.doesNotMatch(answer.stdout,/UserAccounts|AutoLogon|Password|DiskConfiguration|<AcceptEula>true|RunSynchronous|LabConfig|Bypass/i);
    assert.equal(result.sha256.length,64);
    const bundle=new URL('../vendor/qxl/',import.meta.url);
    for(const name of ['qxldod.inf','qxldod.cat','qxldod.sys'])assert.deepEqual(spawnSync('tar',['-xOf',file,name.toUpperCase()],{windowsHide:true}).stdout,fs.readFileSync(new URL(name,bundle)));
  });
  await test('Windows display CD: tampered bundle fails instead of staging arbitrary drivers',async()=>{
    const {buildWindowsDisplayMedia}=await import('../server/windows-display.js');
    const home=fs.mkdtempSync(path.join(os.tmpdir(),'agentos-bad-drivers-'));
    for(const name of ['qxldod.inf','qxldod.cat','qxldod.sys'])fs.writeFileSync(path.join(home,name),'tampered');
    assert.throws(()=>buildWindowsDisplayMedia({driverDir:home}),{code:'DISPLAY_DRIVER_INVALID'});
  });
}
if(import.meta.url===pathToFileURL(process.argv[1]||'').href){let failed=0;await runWindowsDisplayTests(async(name,fn)=>{try{await fn();console.log('PASS',name);}catch(e){failed++;console.error('FAIL',name,e);}});process.exitCode=failed?1:0;}
