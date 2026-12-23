import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {execFile} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {pathToFileURL} from 'node:url';

export async function runProjectClientTests(test){
  const load=()=>import('../client/agentos.mjs');
  async function fixture(handler,home=fs.mkdtempSync(path.join(os.tmpdir(),'agentos-project-client-'))){
    const token='a'.repeat(24),calls=[];
    const server=http.createServer((req,res)=>{let body='';req.setEncoding('utf8');req.on('data',x=>body+=x);req.on('end',()=>{calls.push({url:req.url,headers:req.headers,body});handler(req,res,body);});});
    await new Promise(r=>server.listen(0,'127.0.0.1',r));
    const data={port:server.address().port,token,pid:process.pid,projectApi:{version:1,basePath:'/api/v1',authentication:'bearer'}};
    fs.writeFileSync(path.join(home,'console.json'),JSON.stringify(data));
    return {home,data,calls,close:()=>new Promise(r=>{server.close(r);server.closeAllConnections();})};
  }
  const ok=(res,value)=>{res.setHeader('content-type','application/json');res.end(JSON.stringify(value));};
  const envelope=value=>({apiVersion:1,isError:false,content:[{type:'text',text:JSON.stringify(value)}]});
  const child=(args)=>new Promise(resolve=>execFile(process.execPath,args,{windowsHide:true,timeout:10000},(error,stdout,stderr)=>resolve({error,stdout,stderr})));
  await test('Project client: header credentials, MCP raw result and parsed JSON work without an agent',async()=>{
    const {createAgentOSClient}=await load();
    const f=await fixture((req,res,body)=>ok(res,req.url.endsWith('/tools')?{apiVersion:1,canManage:true,tools:[{name:'agentos_capture_list',inputSchema:{type:'object'}}]}:envelope(JSON.parse(body))));
    try{
      const client=createAgentOSClient({home:f.home});assert.equal((await client.listTools()).tools[0].name,'agentos_capture_list');
      assert.deepEqual(await client.call('agentos_capture_list',{id:'我的虚拟机'}),{name:'agentos_capture_list',arguments:{id:'我的虚拟机'}});
      const raw=await client.callTool('agentos_capture_list',{id:'vm-test'});assert.equal(raw.isError,false);assert(raw.content);
      assert(f.calls.every(c=>c.headers.authorization==='Bearer '+f.data.token&&!c.url.includes(f.data.token)&&!c.url.includes('?')));
    }finally{await f.close();}
  });
  await test('Project client: reads rotated discovery for each call without credential or endpoint overrides',async()=>{
    const {createAgentOSClient}=await load(),first=await fixture((req,res)=>ok(res,envelope({engine:1})));let second;
    try{
      const client=createAgentOSClient({home:first.home});assert.equal((await client.call('agentos_status')).engine,1);
      second=await fixture((req,res)=>ok(res,envelope({engine:2})),first.home);assert.equal((await client.call('agentos_status')).engine,2);
      for(const patch of [{port:0},{token:'bad\nheader'},{projectApi:{version:2,basePath:'/api/v1',authentication:'bearer'}},{projectApi:{version:1,basePath:'http://example.com',authentication:'bearer'}}]){
        fs.writeFileSync(path.join(first.home,'console.json'),JSON.stringify({...second.data,...patch}));await assert.rejects(()=>client.call('agentos_status'),e=>['INVALID_DISCOVERY','API_VERSION_UNSUPPORTED'].includes(e.code)&&e.outcomeUnknown===false);
      }
      assert.equal(second.calls.length,1);
    }finally{await first.close();await second?.close();}
  });
  await test('Project client: tool and transport errors stay distinct and mutations are never replayed',async()=>{
    const {createAgentOSClient}=await load();let mode='policy';
    const f=await fixture((req,res)=>{if(mode==='disconnect')return req.socket.destroy();if(mode==='timeout')return;ok(res,{apiVersion:1,isError:true,content:[{type:'text',text:JSON.stringify({code:'ENV_OUT_OF_SCOPE',error:'Denied'})}]});});
    try{
      const client=createAgentOSClient({home:f.home,timeoutMs:50});
      await assert.rejects(()=>client.call('agentos_capture_start',{id:'vm-test'}),e=>e.code==='ENV_OUT_OF_SCOPE'&&!e.outcomeUnknown);
      mode='disconnect';await assert.rejects(()=>client.call('agentos_capture_start',{id:'vm-test'}),e=>e.code==='TRANSPORT_ERROR'&&e.outcomeUnknown);
      mode='timeout';await assert.rejects(()=>client.call('agentos_capture_start',{id:'vm-test'}),e=>e.code==='TIMEOUT'&&e.outcomeUnknown);
      assert.equal(f.calls.length,3);
    }finally{await f.close();}
  });
  await test('Project client: rejects oversized requests before dispatch and bounds response bodies',async()=>{
    const {createAgentOSClient}=await load();
    const f=await fixture((req,res)=>res.end('x'.repeat(32*1024*1024+1)));
    try{
      const client=createAgentOSClient({home:f.home});
      await assert.rejects(()=>client.call('agentos_write_file',{id:'vm-test',content:'x'.repeat(9*1024*1024)}),e=>e.code==='REQUEST_TOO_LARGE'&&!e.outcomeUnknown);assert.equal(f.calls.length,0);
      await assert.rejects(()=>client.call('agentos_capture_start',{id:'vm-test'}),e=>e.code==='RESPONSE_TOO_LARGE'&&e.outcomeUnknown);assert.equal(f.calls.length,1);
    }finally{await f.close();}
  });
  await test('Project client: malformed HTTP and tool error bodies reject without crashing the project process',async()=>{
    const malformed=[null,[],true,'bad',{}, {code:'ENV_OUT_OF_SCOPE',error:null}];let index=0;
    const f=await fixture((req,res)=>{res.statusCode=index<malformed.length?500:200;const value=malformed[index++%malformed.length];ok(res,{apiVersion:1,isError:true,content:[{type:'text',text:JSON.stringify(value)}]});});
    try{
      const script=`import {createAgentOSClient,AgentOSError} from ${JSON.stringify(new URL('../client/agentos.mjs',import.meta.url).href)};
const client=createAgentOSClient({home:${JSON.stringify(f.home)}});let caught=0;
for(let i=0;i<12;i++){try{await client.call('agentos_capture_stop',{id:'vm-test',captureId:'test'});throw Error('Expected rejection');}catch(e){if(!(e instanceof AgentOSError)||!e.outcomeUnknown)throw e;caught++;}}
console.log(caught);`;
      const result=await child(['--input-type=module','-e',script]);assert.equal(result.error,null,result.stderr);assert.equal(result.stdout.trim(),'12');assert.equal(f.calls.length,12);
    }finally{await f.close();}
  });
  await test('Project example: an uncertain stop is never repeated by cleanup',async()=>{
    const names=[];
    const f=await fixture((req,res,body)=>{
      if(req.url.endsWith('/tools'))return ok(res,{apiVersion:1,tools:['agentos_network_status','agentos_capture_start','agentos_exec','agentos_capture_stop','agentos_capture_export'].map(name=>({name}))});
      const {name}=JSON.parse(body);names.push(name);
      if(name==='agentos_capture_stop')return req.socket.destroy();
      ok(res,envelope(name==='agentos_network_status'?{running:true,verified:true,mode:'internet'}:name==='agentos_capture_start'?{captureId:'test',status:'running'}:{code:0}));
    });
    try{
      const result=await child([fileURLToPath(new URL('../examples/project-capture.mjs',import.meta.url)),'--home',f.home,'--id','vm-test','--output',path.join(f.home,'capture.pcap')]);
      assert(result.error,'Uncertain stop must not be reported as success');assert.match(result.stderr,/TRANSPORT_ERROR/);
      assert.equal(names.filter(name=>name==='agentos_capture_stop').length,1);assert(!names.includes('agentos_capture_export'));
    }finally{await f.close();}
  });
}
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){let failed=0;await runProjectClientTests(async(name,fn)=>{try{await fn();console.log('PASS',name);}catch(e){failed++;console.error('FAIL',name,e.message);}});process.exitCode=failed?1:0;}
