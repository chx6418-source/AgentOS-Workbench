// Explicit benign project-side integration. Does not start a VM or enable networking.
// node examples/project-capture.mjs --id <VM> --output <new file in AGENTOS_TRANSFER_ROOT>
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {createAgentOSClient} from '../client/agentos.mjs';

const option=name=>{const i=process.argv.indexOf(name);return i<0?undefined:process.argv[i+1];};
const id=option('--id'),output=option('--output');
if(!id||!output)throw Error('Usage: project-capture.mjs --id <VM> --output <new exchange-root .pcap>');
const hostPath=path.resolve(output);if(fs.existsSync(hostPath))throw Error('Output already exists');
const client=createAgentOSClient({home:option('--home')}),catalog=await client.listTools();
for(const name of ['agentos_network_status','agentos_capture_start','agentos_exec','agentos_capture_stop','agentos_capture_export'])if(!catalog.tools.some(t=>t.name===name))throw Error('Required tool missing: '+name);
const before=await client.call('agentos_network_status',{id});
if(!before.running||!before.verified)throw Error('Target must already be running with verified networking');
let active=null,stopAttempted=false;
try{
  const capture=await client.call('agentos_capture_start',{id,durationSeconds:10,maxBytes:65536});active=capture.captureId;
  if(capture.status!=='running')throw Error('Capture did not reach running state');
  const during=await client.call('agentos_network_status',{id});
  if(!during.verified||during.mode!==before.mode)throw Error('Network state changed during capture');
  const command=await client.call('agentos_exec',{id,command:"Write-Output 'AGENTOS-PROJECT-API-OK'",timeoutMs:15000});
  stopAttempted=true;
  const stopped=await client.call('agentos_capture_stop',{id,captureId:active});active=null;
  if(stopped.status!=='completed'||command.code!==0)throw Error('Capture or benign Guest command did not complete');
  const exported=await client.call('agentos_capture_export',{id,captureId:stopped.captureId,hostPath});
  const data=fs.readFileSync(hostPath);if(data.length!==exported.bytes||crypto.createHash('sha256').update(data).digest('hex')!==exported.sha256)throw Error('Export hash mismatch');
  const after=await client.call('agentos_network_status',{id});
  if(!after.running||!after.verified||after.mode!==before.mode)throw Error('VM or network changed');
  console.log(JSON.stringify({status:'PASS',client:'ordinary Node project process; no agent or model',apiVersion:1,id,before,during,after,command,stopped,exported},null,2));
}finally{
  // Cleanup may send the first stop for a known capture, never replay an uncertain stop.
  if(active&&!stopAttempted){try{await client.call('agentos_capture_stop',{id,captureId:active});}catch{console.error('Capture cleanup unconfirmed; query agentos_capture_list. Its time/size limits remain active.');}}
  else if(active)console.error('Capture stop unconfirmed; query agentos_capture_list before any retry. Its time/size limits remain active.');
}
