import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
export async function runGuestControlTests(test){
  await test('Guest control: capabilities distinguish a complete Windows/Linux Guest from mobile limitations',async()=>{
    const {describeGuestControl}=await import('../server/guest-control.js');
    const win=describeGuestControl({backend:'qemu',guestOs:'windows',runtime:'wsl-standard',sshReady:true,guestAdmin:{verified:true,user:'agentos-recovery'},desktopState:'ready'});
    assert.equal(win.elevatedExecution,'configured');assert.equal(win.desktopInput,true);assert.equal(win.hostControl,false);
    const linux=describeGuestControl({backend:'qemu',kind:'cloud',linuxDesktop:'xfce',desktopState:'ready'});assert.equal(linux.elevatedExecution,'root');assert.equal(linux.desktopInput,true);
    const ios=describeGuestControl({backend:'ios'});assert.equal(ios.elevatedExecution,'unsupported');assert.equal(ios.commandExecution,false);assert.equal(ios.desktopInput,false);assert.ok(ios.limitations.length);
    assert.equal(describeGuestControl({backend:'android'}).elevatedExecution,'image-dependent');
  });
  await test('Guest control: privileged Windows exec validates administrator identity and preserves ordinary default',async()=>{
    const {createRegistry}=await import('../server/registry.js'),{createTools}=await import('../server/tools.js');const registry=createRegistry({home:fs.mkdtempSync(path.join(os.tmpdir(),'agentos-control-'))});registry.init();
    const keyFile=path.join(registry.home,'client'),knownHostsFile=path.join(registry.home,'known');fs.writeFileSync(keyFile,'test');fs.writeFileSync(knownHostsFile,'test');
    const env=await registry.create({backend:'qemu',kind:'guided',guestOs:'windows',image:'qemu-windows-11-eval',diskFile:'owned.qcow2',sshPort:23456,sshReady:true,sshUser:'agentos-lab',keyFile,knownHostsFile,guestAdmin:{verified:true,user:'agentos-recovery',sid:'S-1-5-21-1-2-3-1002'}});
    const calls=[];let admin=true;
    const tools=createTools({registry,catalog:{entries:[]},detectImpl:async()=>({}),whichImpl:s=>s,spawnDetached(){throw Error('no startup');},runImpl:async args=>{calls.push(args);const script=Buffer.from(args.at(-1).split(' ').at(-1),'base64').toString('utf16le');return {code:0,stdout:script.includes('agentos-windows-ssh-v1')?JSON.stringify({protocol:'agentos-windows-ssh-v1',os:'Win32NT',computer:'TEST',user:'agentos-recovery',sid:env.guestAdmin.sid,administrator:admin}):'done',stderr:''};}});
    const plain=await tools.call('agentos_exec',{id:env.id,command:'whoami'});assert.notEqual(plain.isError,true);assert.ok(calls.at(-1).includes('agentos-lab@127.0.0.1'));
    const elevated=await tools.call('agentos_exec',{id:env.id,command:'whoami',privileged:true});assert.notEqual(elevated.isError,true);assert.ok(calls.at(-1).includes('agentos-recovery@127.0.0.1'));assert.equal(registry.get(env.id).sshUser,'agentos-lab');
    for(const name of ['agentos_read_file','agentos_write_file','agentos_list_files']){
      const result=await tools.call(name,{id:env.id,path:'C:/ProgramData/AgentOS/test.txt',content:'fixture',privileged:true});
      assert.notEqual(result.isError,true);assert.ok(calls.at(-1).includes('agentos-recovery@127.0.0.1'),name+' must select administrator');
    }
    assert.equal(registry.get(env.id).sshUser,'agentos-lab');
    const before= calls.length;admin=false;const denied=await tools.call('agentos_exec',{id:env.id,command:'MUST-NOT-RUN',privileged:true});assert.equal(denied.isError,true);assert.equal(calls.length,before+1,'only identity probe may run after administrator rights are lost');
    const probe=Buffer.from(calls.at(-1).at(-1).split(' ').at(-1),'base64').toString('utf16le');assert.ok(probe.includes('agentos-windows-ssh-v1'));assert.ok(!probe.includes('MUST-NOT-RUN'));
  });
  await test('Guest control: scoped authorization applies equally to every common desktop/elevated operation',async()=>{
    const {createUnmanagedPolicy}=await import('../server/policy.js');const p=createUnmanagedPolicy({allowRoot:true,allowedEnvIds:['owned-test']});
    for(const name of ['agentos_control_status','agentos_desktop_screenshot','agentos_desktop_input','agentos_app_install','agentos_device_screenshot']){p.check(name,{id:'owned-test'});assert.throws(()=>p.check(name,{id:'another-test'}));}
    assert.throws(()=>createUnmanagedPolicy({allowRoot:false}).check('agentos_desktop_input',{id:'owned-test'}));
    for(const name of ['agentos_read_file','agentos_list_files']){
      createUnmanagedPolicy({allowRoot:false}).check(name,{id:'owned-test'});
      assert.throws(()=>createUnmanagedPolicy({allowRoot:false}).check(name,{id:'owned-test',privileged:true}),{code:'UNMANAGED_ROOT_DISABLED'});
    }
  });
  await test('Guest control: all clients discover the same elevated file and command contract',async()=>{
    const {TOOL_DEFINITIONS}=await import('../server/tools.js');
    const {describeGuestControl}=await import('../server/guest-control.js');
    const names=['agentos_exec','agentos_read_file','agentos_write_file','agentos_list_files','agentos_upload_file','agentos_download_file'];
    for(const name of names)assert.equal(TOOL_DEFINITIONS.find(t=>t.name===name).inputSchema.properties.privileged?.type,'boolean',name);
    const control=describeGuestControl({backend:'qemu',guestOs:'windows',guestAdmin:{verified:true}});
    assert.deepEqual(control.privilegeInterface.tools,names);assert.equal(control.privilegeInterface.request.privileged,true);
  });
}
if(import.meta.url===pathToFileURL(process.argv[1]||'').href){let failed=0;await runGuestControlTests(async(n,f)=>{try{await f();console.log('PASS',n);}catch(e){failed++;console.error('FAIL',n,e.message);}});process.exitCode=failed?1:0;}
