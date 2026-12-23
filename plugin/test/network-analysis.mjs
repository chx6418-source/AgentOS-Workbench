import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {EventEmitter} from 'node:events';
import {createRegistry} from '../server/registry.js';
import {createTools} from '../server/tools.js';
import {createUnmanagedPolicy} from '../server/policy.js';

export async function runNetworkAnalysisTests(test) {
  const load=()=>import('../server/network-analysis.js');
  async function fixture(){
    const home=fs.mkdtempSync(path.join(os.tmpdir(),'agentos-capture-')),registry=createRegistry({home});registry.init();
    const env=await registry.create({backend:'qemu',kind:'guided',runtime:'wsl-standard',diskFile:path.join(home,'disks','system.qcow2'),storageDir:path.join(home,'vm')});
    const calls=[];let running=true;const rows=[];
    const runtime={meta:e=>path.join(e.storageDir,'windows11-standard'),isRunning:async()=>running,networkStatus:async()=>({id:env.id,running,mode:'internet',configuredMode:'isolated',verified:true,isolationVerified:false,configurationMatches:false}),captureStart:async(e,options)=>{calls.push(options);return{captureId:'a'.repeat(32),status:'running'};},captureStop:async(e,id)=>({captureId:id,status:'completed'}),captureList:async()=>({id:env.id,captures:rows})};
    const transferRoot=path.join(home,'exchange');fs.mkdirSync(transferRoot);
    const service=(await load()).createNetworkAnalysis({registry,runtime,transferRoot});
    return {home,registry,env,runtime,service,calls,rows,transferRoot,setRunning:v=>{running=v;}};
  }
  await test('Network: effective status is not inferred from configured mode and running changes are refused',async()=>{
    const f=await fixture(),status=await f.service.status({id:f.env.id});
    assert.equal(status.mode,'internet');assert.equal(status.configuredMode,'isolated');assert.equal(status.isolationVerified,false);
    await assert.rejects(()=>f.service.set({id:f.env.id,mode:'isolated',confirm:true}),{code:'ENV_RUNNING'});
    f.setRunning(false);await f.service.set({id:f.env.id,mode:'isolated',confirm:true});assert.equal(f.registry.get(f.env.id).networkMode,'isolated');
    await assert.rejects(()=>f.service.set({id:f.env.id,mode:'internet'}),{code:'APPROVAL_REQUIRED'});
    await assert.rejects(()=>f.service.set({id:f.env.id,mode:'internet',confirm:true,hostfwd:'unsafe'}),{code:'INVALID_PARAMS'});
  });
  await test('Capture: scope, unmanaged opt-in and unsupported backends fail before runtime',async()=>{
    const f=await fixture();
    const spawnDetached=()=>{throw Error('unexpected VM mutation');};
    const scope=createTools({registry:f.registry,catalog:{entries:[]},spawnDetached,policy:createUnmanagedPolicy({allowRoot:true,allowedEnvIds:[f.env.id]})});
    for(const name of ['agentos_network_status','agentos_network_set','agentos_capture_start','agentos_capture_stop','agentos_capture_list','agentos_capture_export','agentos_capture_delete','agentos_capture_delete_many']){
      assert.ok(scope.listTools().some(t=>t.name===name),name);
      const result=await scope.call(name,{id:'other-vm'});assert.equal(JSON.parse(result.content[0].text).code,'ENV_OUT_OF_SCOPE');
    }
    const disabled=createTools({registry:f.registry,catalog:{entries:[]},spawnDetached,policy:createUnmanagedPolicy()});
    for(const name of ['agentos_network_set','agentos_capture_start','agentos_capture_stop','agentos_capture_export','agentos_capture_delete','agentos_capture_delete_many'])assert.equal(JSON.parse((await disabled.call(name,{id:f.env.id})).content[0].text).code,'UNMANAGED_ROOT_DISABLED');
    for(const patch of [{managedOwner:{scopeId:'core'}},{backend:'docker'},{runtime:'native',image:'qemu-linux'}]){
      await f.registry.update(f.env.id,{backend:'qemu',runtime:'wsl-standard',managedOwner:null,...patch});
      await assert.rejects(()=>f.service.start({id:f.env.id}),{code:'NETWORK_UNSUPPORTED'});
    }
    assert.equal(f.calls.length,0);
  });
  await test('Capture: bounded options only and no network switch during capture',async()=>{
    const f=await fixture();await f.service.start({id:f.env.id});assert.deepEqual(f.calls,[{durationSeconds:60,maxBytes:16777216}]);
    for(const extra of [{durationSeconds:0},{durationSeconds:901},{maxBytes:1},{maxBytes:134217729},{maxBytes:1.5},{file:'D:\\outside.pcap'},{netdevId:'other'},{durationSeconds:'60'}])await assert.rejects(()=>f.service.start({id:f.env.id,...extra}),{code:'INVALID_PARAMS'});
    assert.equal(f.registry.get(f.env.id).networkMode,undefined);assert.equal(f.calls.length,1);
    await assert.rejects(()=>f.service.stop({id:f.env.id,captureId:'../capture'}),{code:'INVALID_PARAMS'});
  });
  await test('Capture delete: requires exact confirmed identity, no hash/file prerequisite, no arbitrary paths',async()=>{
    const f=await fixture(),captureId='d'.repeat(32),deleted=[];
    f.runtime.captureDelete=async(env,id,confirm)=>{deleted.push({id:env.id,captureId:id,confirm});return{id:env.id,captureId:id,deleted:true,bytesDeleted:0};};
    for(const confirm of [undefined,false,1,'true'])await assert.rejects(()=>f.service.delete({id:f.env.id,captureId,confirm}),{code:'APPROVAL_REQUIRED'});
    for(const extra of [{captureId:'../outside'},{hostPath:'D:/outside'},{all:true}])await assert.rejects(()=>f.service.delete({id:f.env.id,captureId,confirm:true,...extra}),{code:'INVALID_PARAMS'});
    assert.equal(deleted.length,0);f.setRunning(false);
    assert.equal((await f.service.delete({id:f.env.id,captureId,confirm:true})).deleted,true);
    assert.deepEqual(deleted,[{id:f.env.id,captureId,confirm:true}]);
    await f.registry.update(f.env.id,{managedOwner:{scopeId:'core'}});
    await assert.rejects(()=>f.service.delete({id:f.env.id,captureId,confirm:true}),{code:'NETWORK_UNSUPPORTED'});assert.equal(deleted.length,1);
  });
  await test('Capture batch delete: validates every ID before runtime and returns per-item outcomes unchanged',async()=>{
    const f=await fixture(),captureIds=['a'.repeat(32),'b'.repeat(32)],calls=[];
    const result={id:f.env.id,requested:2,deleted:1,skipped:1,failed:0,bytesDeleted:24,results:[{captureId:captureIds[0],status:'deleted',bytesDeleted:24},{captureId:captureIds[1],status:'skipped',code:'CAPTURE_ACTIVE',message:'still capturing'}]};
    f.runtime.captureDeleteMany=async(env,ids,confirm)=>{calls.push({id:env.id,captureIds:ids,confirm});return result;};
    for(const confirm of [undefined,false,1,'true'])await assert.rejects(()=>f.service.deleteMany({id:f.env.id,captureIds,confirm}),{code:'APPROVAL_REQUIRED'});
    for(const ids of [undefined,null,[],captureIds[0],[captureIds[0],'../outside'],[captureIds[0],captureIds[0]],[1],Array.from({length:101},(_,i)=>i.toString(16).padStart(32,'0'))])await assert.rejects(()=>f.service.deleteMany({id:f.env.id,captureIds:ids,confirm:true}),{code:'INVALID_PARAMS'});
    await assert.rejects(()=>f.service.deleteMany({id:f.env.id,captureIds,confirm:true,all:true}),{code:'INVALID_PARAMS'});
    assert.equal(calls.length,0);assert.deepEqual(await f.service.deleteMany({id:f.env.id,captureIds,confirm:true}),result);
    assert.deepEqual(calls,[{id:f.env.id,captureIds,confirm:true}]);
    await f.registry.update(f.env.id,{managedOwner:{scopeId:'core'}});
    await assert.rejects(()=>f.service.deleteMany({id:f.env.id,captureIds,confirm:true}),{code:'NETWORK_UNSUPPORTED'});
  });
  await test('Capture export: owned finalized PCAP only, hash verified, exchange root and no overwrite',async()=>{
    const f=await fixture(),captureId='b'.repeat(32),folder=path.join(f.runtime.meta(f.env),'captures',captureId);fs.mkdirSync(folder,{recursive:true});
    const file=path.join(folder,'capture.pcap'),data=Buffer.alloc(24);data.writeUInt32LE(0xa1b2c3d4);data.writeUInt16LE(2,4);data.writeUInt16LE(4,6);data.writeUInt32LE(65535,16);data.writeUInt32LE(1,20);fs.writeFileSync(file,data);
    const row={captureId,status:'completed',bytes:24,sha256:crypto.createHash('sha256').update(data).digest('hex'),file:captureId+'/capture.pcap'};f.rows.push(row);
    const hostPath=path.join(f.transferRoot,'result.pcap');assert.equal((await f.service.export({id:f.env.id,captureId,hostPath})).sha256,row.sha256);assert.deepEqual(fs.readFileSync(hostPath),data);
    await assert.rejects(()=>f.service.export({id:f.env.id,captureId,hostPath}),{code:'TRANSFER_EXISTS'});
    await assert.rejects(()=>f.service.export({id:f.env.id,captureId,hostPath:path.join(f.home,'outside.pcap')}),{code:'TRANSFER_PATH_DENIED'});
    const fresh=path.join(f.transferRoot,'fresh.pcap');row.status='running';await assert.rejects(()=>f.service.export({id:f.env.id,captureId,hostPath:fresh}),{code:'CAPTURE_NOT_FINISHED'});
    row.status='completed';fs.appendFileSync(file,'tamper');await assert.rejects(()=>f.service.export({id:f.env.id,captureId,hostPath:fresh}),{code:'CAPTURE_INVALID'});assert.equal(fs.existsSync(fresh),false);
    await assert.rejects(()=>f.service.export({id:f.env.id,captureId:'c'.repeat(32),hostPath:fresh}),{code:'CAPTURE_NOT_FOUND'});
  });
  await test('Network MCP: dispatch reaches fixed standard runner with scoped inputs and never changes NAT to capture',async()=>{
    const f=await fixture();await f.registry.update(f.env.id,{diskFile:'D:\\owned\\system.qcow2',storageDir:'D:\\owned',sshPort:23456,networkMode:'internet'});
    fs.writeFileSync(path.join(f.home,'windows11-host.json'),JSON.stringify({distro:'agentos-qemu-host-test',ownerToken:'a'.repeat(64)}));
    const called=[],tools=createTools({registry:f.registry,catalog:{entries:[]},spawnDetached:()=>{throw Error('unexpected launch');},whichImpl:s=>s,policy:createUnmanagedPolicy({allowRoot:true,allowedEnvIds:[f.env.id]}),runImpl:async(argv,options)=>{const payload=JSON.parse(options.input);called.push({action:argv.at(-1),vm:payload.vm,input:payload.input});return{code:0,stdout:JSON.stringify({ok:true,result:{id:f.env.id,mode:'internet',verified:true}})};}});
    for(const [name,args]of [['agentos_network_status',{}],['agentos_capture_start',{durationSeconds:5,maxBytes:65536}],['agentos_capture_list',{}],['agentos_capture_stop',{captureId:'a'.repeat(32)}],['agentos_capture_delete',{captureId:'a'.repeat(32),confirm:true}],['agentos_capture_delete_many',{captureIds:['a'.repeat(32),'b'.repeat(32)],confirm:true}]])assert.notEqual((await tools.call(name,{id:f.env.id,...args})).isError,true);
    assert.deepEqual(called.map(x=>x.action),['network-status','capture-start','capture-list','capture-stop','capture-delete','capture-delete-many']);
    assert.deepEqual(called[5].input,{captureIds:['a'.repeat(32),'b'.repeat(32)],confirm:true});
    assert.deepEqual(called[4].input,{captureId:'a'.repeat(32),confirm:true});
    assert.deepEqual(called[1].input,{durationSeconds:5,maxBytes:65536});assert.equal(called[1].vm.networkMode,'internet');assert.equal(f.registry.get(f.env.id).networkMode,'internet');
  });
  await test('Network UI: local auth and permissions guard capture folders; tools use common dispatch',async()=>{
    const {createUiServer}=await import('../server/ui-server.js'),f=await fixture();let allowed=false,opened=0,openSucceeds=true;
    const ui=createUiServer({registry:f.registry,canManage:()=>allowed,catalogLoader:()=>({entries:[]}),networkService:{artifact:async input=>{assert.deepEqual(input,{id:f.env.id,captureId:'a'.repeat(32)});return{file:path.join(f.home,'vm','captures','capture.pcap')};}},openPathImpl:async()=>{opened++;return openSucceeds;},tools:{call:async(name,args)=>({content:[{text:JSON.stringify({id:args.id,called:name})}]})}});
    const {port}=await ui.listen(),base=`http://127.0.0.1:${port}`,body=JSON.stringify({id:f.env.id,captureId:'a'.repeat(32)});
    try{
      assert.equal((await fetch(base+'/api/capture-open',{method:'POST',body})).status,401);
      assert.equal((await fetch(base+'/api/capture-open?t='+ui.token,{method:'POST',body})).status,403);assert.equal(opened,0);
      allowed=true;assert.equal((await fetch(base+'/api/capture-open?t='+ui.token,{method:'POST',body})).status,200);assert.equal(opened,1);
      openSucceeds=false;const failedOpen=await fetch(base+'/api/capture-open?t='+ui.token,{method:'POST',body});assert.equal(failedOpen.status,503);assert.equal((await failedOpen.json()).isError,true);
      const reply=await fetch(base+'/api/call?t='+ui.token,{method:'POST',body:JSON.stringify({tool:'agentos_network_status',args:{id:f.env.id}})});assert.equal(reply.status,200);assert.equal((await reply.json()).called,'agentos_network_status');
    }finally{await ui.close();}
  });
  await test('Network UI: Explorer uses a visible absolute executable and propagates asynchronous launch errors',async()=>{
    const {openPathInFileExplorer}=await import('../server/ui-server.js');
    const calls=[],target='D:\\test folder\\captures';let outcome='error',unreferenced=0;
    const spawnImpl=(...args)=>{calls.push(args);const child=new EventEmitter();child.unref=()=>unreferenced++;queueMicrotask(()=>child.emit(outcome,new Error('spawn ENOENT')));return child;};
    assert.equal(await openPathInFileExplorer(target,{platform:'win32',windowsRoot:'C:\\Windows',spawnImpl}),false);
    assert.equal(calls[0][0],'C:\\Windows\\explorer.exe');assert.deepEqual(calls[0][1],[target]);assert.equal(calls[0][2].windowsHide,false);assert.equal(calls[0][2].shell,false);
    outcome='spawn';assert.equal(await openPathInFileExplorer(target,{platform:'win32',windowsRoot:'C:\\Windows',spawnImpl}),true);assert.equal(unreferenced,1);
  });
}
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){let failed=0;await runNetworkAnalysisTests(async(name,fn)=>{try{await fn();console.log('PASS',name);}catch(error){failed++;console.error('FAIL',name,error);}});process.exitCode=failed?1:0;}
