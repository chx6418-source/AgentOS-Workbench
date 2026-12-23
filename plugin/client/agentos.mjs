// Node18+ project client. No model, MCP SDK, dependencies or automatic replay.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const REQUEST_LIMIT=9*1024*1024,RESPONSE_LIMIT=32*1024*1024;
const REJECTED=new Set(['UNAUTHORIZED','ORIGIN_DENIED','API_NOT_FOUND','INVALID_REQUEST','UNKNOWN_TOOL','JOB_BUSY','UNMANAGED_ROOT_DISABLED','ENV_OUT_OF_SCOPE','INVALID_PARAMS','NETWORK_UNSUPPORTED','ENV_RUNNING','APPROVAL_REQUIRED']);
export class AgentOSError extends Error{
  constructor(code,message,{outcomeUnknown=false,status=0,result}={}){super(message);this.name='AgentOSError';this.code=code;this.outcomeUnknown=outcomeUnknown;this.status=status;if(result)this.result=result;}
}
const fail=(code,message,details)=>new AgentOSError(code,message,details);
function discovery(home){
  let value,fd;
  try{
    fd=fs.openSync(path.join(home,'console.json'),fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW||0));
    const info=fs.fstatSync(fd);if(!info.isFile()||info.size>65536)throw Error('Invalid discovery file');
    value=JSON.parse(fs.readFileSync(fd,'utf8').replace(/^\uFEFF/,''));
  }catch{throw fail('INVALID_DISCOVERY','Cannot read local AgentOS discovery; start the authorized AgentOS engine');}
  finally{if(fd!==undefined)fs.closeSync(fd);}
  if(!value||!Number.isInteger(value.port)||value.port<1||value.port>65535||typeof value.token!=='string'||!/^[a-f0-9]{24}$/.test(value.token))throw fail('INVALID_DISCOVERY','Invalid local AgentOS port or credentials');
  if(value.projectApi?.version!==1)throw fail('API_VERSION_UNSUPPORTED','AgentOS project API v1 is required; no fallback was attempted');
  if(value.projectApi.basePath!=='/api/v1'||value.projectApi.authentication!=='bearer')throw fail('INVALID_DISCOVERY','Unexpected AgentOS project API contract');
  return {port:value.port,token:value.token};
}
const textContent=value=>Array.isArray(value?.content)?value.content.find(c=>c?.type==='text'&&typeof c.text==='string'):undefined;
function errorBody(value){
  try{
    const parsed=JSON.parse(textContent(value)?.text);
    if(!parsed||typeof parsed!=='object'||Array.isArray(parsed)||typeof parsed.error!=='string'||(parsed.code!==undefined&&typeof parsed.code!=='string'))return null;
    return parsed;
  }catch{return null;}
}
export function createAgentOSClient({home=process.env.AGENTOS_HOME||path.join(os.homedir(),'.agentos'),timeoutMs=900000}={}){
  home=path.resolve(home);
  async function request(route,body,options={}){
    const budget=options.timeoutMs??timeoutMs;
    if(!Number.isInteger(budget)||budget<1||budget>900000)throw fail('INVALID_PARAMS','timeoutMs must be1–900000');
    let data;
    try{data=body===undefined?undefined:JSON.stringify(body);}catch{throw fail('INVALID_PARAMS','Arguments must be JSON serializable');}
    if(data&&Buffer.byteLength(data)>REQUEST_LIMIT)throw fail('REQUEST_TOO_LARGE','Request exceeds9MiB');
    if(options.signal?.aborted)throw fail('ABORTED','Request cancelled before dispatch');
    const connection=discovery(home),outcomeUnknown=body!==undefined;
    return new Promise((resolve,reject)=>{
      let done=false,timer;
      const finish=(error,value)=>{if(done)return;done=true;clearTimeout(timer);error?reject(error):resolve(value);};
      const req=http.request({hostname:'127.0.0.1',port:connection.port,path:'/api/v1/'+route,method:data===undefined?'GET':'POST',
        headers:{authorization:'Bearer '+connection.token,...(data===undefined?{}:{'content-type':'application/json','content-length':Buffer.byteLength(data)})},
        agent:false,signal:options.signal},res=>{
        let count=0;const chunks=[];
        const oversized=()=>{const error=fail('RESPONSE_TOO_LARGE','Response exceeds32MiB; reconcile operation state',{outcomeUnknown});finish(error);res.destroy();req.destroy();};
        if(Number(res.headers['content-length'])>RESPONSE_LIMIT)return oversized();
        res.on('data',chunk=>{count+=chunk.length;if(count>RESPONSE_LIMIT)return oversized();chunks.push(chunk);});
        res.on('aborted',()=>finish(fail('TRANSPORT_ERROR','Response interrupted; operation was not replayed',{outcomeUnknown})));
        res.on('error',()=>finish(fail('TRANSPORT_ERROR','Response failed; operation was not replayed',{outcomeUnknown})));
        res.on('end',()=>{
          if(done)return;
          let value;try{value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));}catch{return finish(fail('INVALID_RESPONSE','Invalid JSON response; reconcile operation state',{outcomeUnknown}));}
          if(value?.apiVersion!==1)return finish(fail('API_VERSION_UNSUPPORTED','Unexpected response version; operation was not replayed',{outcomeUnknown}));
          if(res.statusCode!==200){const e=errorBody(value);return finish(fail(e?.code||(e?'HTTP_ERROR':'INVALID_RESPONSE'),e?.error||'Invalid project API error response; reconcile operation state',{status:res.statusCode,outcomeUnknown:outcomeUnknown&&!REJECTED.has(e?.code),result:value}));}
          finish(null,value);
        });
      });
      req.on('error',error=>finish(error instanceof AgentOSError?error:fail(error.name==='AbortError'?'ABORTED':'TRANSPORT_ERROR','Connection failed; operation was not replayed',{outcomeUnknown})));
      timer=setTimeout(()=>req.destroy(fail('TIMEOUT','Request deadline reached; execution may continue, check state before retrying',{outcomeUnknown})),budget);
      req.end(data);
    });
  }
  async function callTool(name,args={},options={}){
    if(typeof name!=='string'||!/^agentos_[a-z0-9_]+$/.test(name)||!args||typeof args!=='object'||Array.isArray(args))throw fail('INVALID_PARAMS','Expected tool name and argument object');
    const value=await request('call',{name,arguments:args},options);
    if(!Array.isArray(value.content)||(value.isError!==undefined&&typeof value.isError!=='boolean'))throw fail('INVALID_RESPONSE','Expected MCP tool result',{outcomeUnknown:true});
    const {apiVersion,...result}=value;return result;
  }
  return Object.freeze({
    async listTools(options={}){const result=await request('tools',undefined,options);if(!Array.isArray(result.tools))throw fail('INVALID_RESPONSE','Tool catalog missing');return result;},
    callTool,
    async call(name,args={},options={}){
      const result=await callTool(name,args,options);const value=errorBody(result);
      if(result.isError)throw fail(value?.code||(value?'TOOL_ERROR':'INVALID_RESPONSE'),value?.error||'Invalid tool error response; reconcile operation state',{outcomeUnknown:!REJECTED.has(value?.code),result});
      const first=textContent(result);
      if(!first)throw fail('INVALID_RESPONSE','Use callTool for non-JSON content',{outcomeUnknown:true});
      try{return JSON.parse(first.text);}catch{throw fail('INVALID_RESPONSE','Tool result is not JSON; use callTool',{outcomeUnknown:true,result});}
    }
  });
}
