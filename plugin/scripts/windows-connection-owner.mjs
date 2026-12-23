// Owner-only continuation. Not exposed through scoped MCP. Every action is explicit;
// default is an offline status, and never starts a VM or marks SSH ready.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {createRegistry} from '../server/registry.js';
import {createQemuBackend} from '../server/backends/qemu.js';
import {defaultSpawnDetached} from '../server/runtime.js';
import {finishWindowsAttach} from '../server/windows-guest.js';
function arg(name,fallback=null){const i=process.argv.indexOf(name);return i<0?fallback:process.argv[i+1];}
const file=arg('--connection');const action=arg('--action','status');
if(!file || !path.isAbsolute(file))throw Error('--connection requires an absolute prepared connection.json path');
const connection=JSON.parse(fs.readFileSync(file,'utf8'));
const registry=createRegistry({home:connection.home});const env=registry.get(connection.id);
if(env.managedOwner || env.backend!=='qemu' || !/^qemu-windows-/.test(env.image||''))throw Error('Selected record is not a standalone Windows VM');
const backend=createQemuBackend({registry,spawnDetached:defaultSpawnDetached});
if(action==='status'){
  console.log(JSON.stringify({id:env.id,registeredStatus:env.status,sshReady:env.sshReady===true,account:env.sshUser||null,preparedMedia:fs.existsSync(connection.setupIso),guestState:'NOT_PROBED_OFFLINE_STATUS',next:'start-setup explicitly starts the VM with a read-only setup CD; attach verifies SSH only after the owner configures the Guest.'},null,2));
}else if(action==='start-setup'){
  if(process.argv.includes('--confirm-start')!==true)throw Error('Requires --confirm-start; save other work and ensure sufficient host memory first');
  if(await backend.isRunning(env))throw Error('Guest is already running; save files and stop it normally before attaching the one-time setup CD');
  if(!connection.setupIsoSha256 || crypto.createHash('sha256').update(fs.readFileSync(connection.setupIso)).digest('hex')!==connection.setupIsoSha256)throw Error('Setup media digest mismatch');
  await registry.update(env.id,{sshReady:false}); // Re-enrollment revokes an older usable connection before private media boots.
  const result=await backend.start({...env,isoFile:connection.setupIso,installationMediaAttached:true},{waitMs:0});
  await registry.update(env.id,{...result,setupMediaMounted:true});
  console.log(JSON.stringify({id:env.id,...result,next:'Inside this Windows Guest, run the reviewed SETUP.PS1 from the CD as administrator with -Apply. Then use action attach. Original installation ISO and disk remain unchanged.'},null,2));
}else if(action==='attach'){
  console.log(JSON.stringify(await finishWindowsAttach({registry,backend,env,connection}),null,2));
}else if(action==='desktop'){
  console.log(JSON.stringify(await backend.openDisplay(env),null,2));
}else throw Error('Unknown action; use status | start-setup | attach | desktop');
