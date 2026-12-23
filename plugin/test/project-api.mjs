import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {createRegistry} from '../server/registry.js';
import {createTools} from '../server/tools.js';
import {createUnmanagedPolicy} from '../server/policy.js';
import {createUiServer} from '../server/ui-server.js';

export async function runProjectApiTests(test){
  async function fixture(){
    const home=fs.mkdtempSync(path.join(os.tmpdir(),'agentos-project-api-')),registry=createRegistry({home});registry.init();
    let manage=false,job=false,release;const calls=[];
    const policy=()=>createUnmanagedPolicy({allowRoot:manage,allowedEnvIds:['allowed-vm']});
    const real=createTools({registry,catalog:{entries:[]},spawnDetached:()=>{throw Error('Unexpected VM launch');},policy:{check:(...a)=>policy().check(...a),allowsEnv:id=>policy().allowsEnv(id)}});
    const tools={listTools:()=>real.listTools(),call:async(name,args)=>{
      calls.push({name,args});
      if(name==='agentos_capture_start'&&manage){await new Promise(r=>{release=r;});return{content:[{type:'text',text:'{"started":true}'}],isError:false};}
      return real.call(name,args);
    }};
    const ui=createUiServer({registry,tools,catalogLoader:()=>({entries:[]}),canManage:()=>manage,setupService:{status:()=>({status:job?'running':'idle'})}});
    const {port}=await ui.listen();const base=`http://127.0.0.1:${port}`;
    const request=(route,body,headers={authorization:`Bearer ${ui.token}`})=>fetch(base+route,{method:body===undefined?'GET':'POST',headers,body:body===undefined?undefined:typeof body==='string'?body:JSON.stringify(body)});
    return{home,registry,real,tools,ui,calls,request,setManage:x=>manage=x,setJob:x=>job=x,release:()=>release?.()};
  }
  await test('Project API: discovers the MCP catalog and returns identical policy-controlled results',async()=>{
    const f=await fixture();try{
      const r=await f.request('/api/v1/tools');assert.equal(r.status,200);const catalog=await r.json();assert.equal(catalog.apiVersion,1);assert.deepEqual(catalog.tools,f.real.listTools());assert.equal(catalog.canManage,false);
      for(const name of ['agentos_network_status','agentos_capture_export','agentos_capture_delete','agentos_capture_delete_many','agentos_exec','agentos_desktop_input'])assert(catalog.tools.some(t=>t.name===name));
      const discovery=JSON.parse(fs.readFileSync(f.ui.consoleFile,'utf8'));assert.deepEqual(discovery.projectApi,{version:1,basePath:'/api/v1',authentication:'bearer'});
      const {createAgentOSClient}=await import('../client/agentos.mjs');const actual=await createAgentOSClient({home:f.home}).call('agentos_env_list');assert.deepEqual(actual.environments,[]);
      const args={id:'outside-vm'};const called=await f.request('/api/v1/call',{name:'agentos_network_status',arguments:args});const body=await called.json();assert.equal(body.apiVersion,1);delete body.apiVersion;assert.deepEqual(body,await f.real.call('agentos_network_status',args));assert.equal(JSON.parse(body.content[0].text).code,'ENV_OUT_OF_SCOPE');
      const disabled=await(await f.request('/api/v1/call',{name:'agentos_exec',arguments:{id:'allowed-vm',command:'whoami'}})).json();assert.equal(JSON.parse(disabled.content[0].text).code,'UNMANAGED_ROOT_DISABLED');
      const old=await f.request('/api/call?t='+f.ui.token,{tool:'agentos_capture_list',args},{ });assert.equal(old.status,400);
      const deleteArgs={id:'allowed-vm',captureId:'a'.repeat(32),confirm:true};
      const deniedDelete=await(await f.request('/api/v1/call',{name:'agentos_capture_delete',arguments:deleteArgs})).json();assert.equal(JSON.parse(deniedDelete.content[0].text).code,'UNMANAGED_ROOT_DISABLED');
      const oldDelete=await f.request('/api/call?t='+f.ui.token,{tool:'agentos_capture_delete',args:deleteArgs},{});assert.equal(oldDelete.status,400);assert.equal((await oldDelete.json()).code,'UNMANAGED_ROOT_DISABLED');
      const batchArgs={id:'allowed-vm',captureIds:['a'.repeat(32)],confirm:true};
      const batch=await(await f.request('/api/v1/call',{name:'agentos_capture_delete_many',arguments:batchArgs})).json();assert.equal(JSON.parse(batch.content[0].text).code,'UNMANAGED_ROOT_DISABLED');
      const nativeBatch=await f.request('/api/call?t='+f.ui.token,{tool:'agentos_capture_delete_many',args:batchArgs},{});assert.equal(nativeBatch.status,400);assert.equal((await nativeBatch.json()).code,'UNMANAGED_ROOT_DISABLED');
    }finally{await f.ui.close();}
  });
  await test('Project API: rejects URL credentials, browser origins, malformed requests and unknown tools before dispatch',async()=>{
    const f=await fixture();try{
      assert.equal((await f.request('/api/v1/tools',undefined,{})).status,401);
      assert.equal((await f.request('/api/v1/tools?t='+f.ui.token,undefined,{})).status,401);
      assert.equal((await f.request('/api/v1/tools',undefined,{authorization:`Bearer ${f.ui.token}`,origin:'http://localhost'})).status,403);
      assert.equal((await f.request('/api/v1/call','{')).status,400);
      for(const body of [[],null,{name:'agentos_capture_list',arguments:[]},{name:'agentos_capture_list',arguments:{},extra:true},{name:'toString',arguments:{}}])assert.equal((await f.request('/api/v1/call',JSON.stringify(body))).status,400);
      assert.equal((await f.request('/api/v1/missing')).status,404);assert.equal(f.calls.length,0);
    }finally{await f.ui.close();}
  });
  await test('Project API: shares preparation and mutation serialization with native UI including privileged reads',async()=>{
    const f=await fixture();try{
      f.setManage(true);f.setJob(true);
      for(const name of ['agentos_capture_start','agentos_capture_delete','agentos_capture_delete_many','agentos_read_file']){const r=await f.request('/api/v1/call',{name,arguments:{id:'allowed-vm',privileged:true}});assert.equal(r.status,409);assert.equal(JSON.parse((await r.json()).content[0].text).code,'JOB_BUSY');}
      assert.equal((await f.request('/api/v1/call',{name:'agentos_capture_list',arguments:{id:'outside-vm'}})).status,200);
      f.setJob(false);const first=f.request('/api/v1/call',{name:'agentos_capture_start',arguments:{id:'allowed-vm'}});
      for(let i=0;i<50&&!f.calls.some(c=>c.name==='agentos_capture_start');i++)await new Promise(r=>setTimeout(r,10));
      assert.equal((await f.request('/api/call?t='+f.ui.token,{tool:'agentos_capture_stop',args:{id:'allowed-vm',captureId:'a'.repeat(32)}},{})).status,409);
      f.release();assert.equal((await first).status,200);
      f.setManage(false);const denied=await(await f.request('/api/v1/call',{name:'agentos_exec',arguments:{id:'allowed-vm',command:'whoami'}})).json();assert.equal(JSON.parse(denied.content[0].text).code,'UNMANAGED_ROOT_DISABLED');
    }finally{f.release();await f.ui.close();}
  });
}
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){let failed=0;await runProjectApiTests(async(name,fn)=>{try{await fn();console.log('PASS',name);}catch(e){failed++;console.error('FAIL',name,e.message);}});process.exitCode=failed?1:0;}
