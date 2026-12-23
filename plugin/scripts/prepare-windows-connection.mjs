// Offline preparation only: no VM, network, registry write or service mutation.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import crypto from 'node:crypto';
import {buildSeedIso} from '../server/backends/iso9660.js';
import {createRegistry} from '../server/registry.js';
import {isWindowsGuest} from '../server/windows-guest.js';

function value(flag){const index=process.argv.indexOf(flag);return index<0?null:process.argv[index+1];}
const id=value('--id'),output=value('--output'),home=value('--home') || path.join(os.homedir(),'.agentos');
if(!id || !output || !path.isAbsolute(output))throw Error('Usage: node scripts/prepare-windows-connection.mjs --id <Windows VM> --output <new absolute directory> [--home <registry home>]');
const root=path.resolve(fileURLToPath(new URL('../',import.meta.url)));
const relativeOutput=path.relative(root,path.resolve(output));
if(!relativeOutput || (!relativeOutput.startsWith('..'+path.sep) && !path.isAbsolute(relativeOutput)))throw Error('Private connection material must be outside the plugin package directory');
const registry=createRegistry({home});const env=registry.get(id);
if(env.backend!=='qemu' || !isWindowsGuest(env) || env.managedOwner || !Number.isInteger(env.sshPort))throw Error('Requires an existing standalone Windows QEMU VM with a registered SSH port');
if(fs.existsSync(output))throw Error('Output already exists; refusing to overwrite connection keys');
fs.mkdirSync(output,{recursive:true,mode:0o700});
const system=process.platform==='win32'?path.join(process.env.SystemRoot || 'C:\\Windows','System32'):null;
function execute(command,args){const result=spawnSync(command,args,{encoding:'utf8',windowsHide:true,timeout:30000});if(result.status!==0)throw Error(`${path.basename(command)} failed: ${result.error?.message || result.stderr}`);return result.stdout;}
if(system){
  const identity=execute(path.join(system,'whoami.exe'),['/user','/fo','csv','/nh']);const sid=identity.match(/S-1-5-[\d-]+/)?.[0];
  if(!sid)throw Error('Cannot confirm local file owner');
  execute(path.join(system,'icacls.exe'),[output,'/inheritance:r','/grant:r',`*${sid}:(OI)(CI)F`,'*S-1-5-18:(OI)(CI)F','*S-1-5-32-544:(OI)(CI)F']);
}
const keygen=system?path.join(system,'OpenSSH','ssh-keygen.exe'):'ssh-keygen';
const clientKey=path.join(output,'client_ed25519');const hostKey=path.join(output,'guest_host_ed25519');
for(const file of [clientKey,hostKey])execute(keygen,['-t','ed25519','-N','','-q','-f',file]);
const hostPublic=fs.readFileSync(hostKey+'.pub','utf8').trim().split(/\s+/).slice(0,2).join(' ');
const knownHosts=path.join(output,'known_hosts');fs.writeFileSync(knownHosts,`agentos-${id} ${hostPublic}\n`,{mode:0o600,flag:'wx'});
const plan={version:1,envId:id,user:'agentos-lab',sshPort:env.sshPort};
const files={
  'SETUP.PS1':Buffer.concat([Buffer.from([0xef,0xbb,0xbf]),fs.readFileSync(path.join(root,'scripts','windows-guest-setup.ps1'))]),
  'CLIENT.PUB':fs.readFileSync(clientKey+'.pub'),
  'HOSTKEY':fs.readFileSync(hostKey),
  'HOST.PUB':fs.readFileSync(hostKey+'.pub'),
  'PLAN.JSON':JSON.stringify(plan,null,2),
  'READ_ME.TXT':'Run SETUP.PS1 inside the selected QEMU Windows Guest only. Default prints a plan. Administrator -Apply configures an ordinary lab account and key-only SSH. Never run on the host. This private media contains the Guest SSH host key; do not publish it.\r\n'
};
const mediaDir=path.join(output,'guest-media');fs.mkdirSync(mediaDir);
for(const [name,content]of Object.entries(files))fs.writeFileSync(path.join(mediaDir,name),content,{mode:0o600,flag:'wx'});
const iso=path.join(output,'agentos-connection.iso');fs.writeFileSync(iso,buildSeedIso({volumeId:'AGENTOS_CONNECT',files:Object.entries(files).map(([name,content])=>({name,content})),longNames:true}),{mode:0o600,flag:'wx'});
const transferRoot=path.join(output,'exchange');fs.mkdirSync(transferRoot);
const connection={version:1,preparedOnly:true,home:registry.home,id,guestOs:'windows',sshUser:plan.user,sshPort:env.sshPort,keyFile:clientKey,knownHostsFile:knownHosts,setupIso:iso,setupIsoSha256:crypto.createHash('sha256').update(fs.readFileSync(iso)).digest('hex'),transferRoot,hostFingerprint:execute(keygen,['-lf',hostKey+'.pub']).trim(),guestSetup:'NOT_RUN',guestConnection:'NOT_TESTED'};
fs.writeFileSync(path.join(output,'connection.json'),JSON.stringify(connection,null,2)+'\n',{flag:'wx',mode:0o600});
console.log(JSON.stringify({prepared:true,id,connectionFile:path.join(output,'connection.json'),setupIso:iso,transferRoot,guestStarted:false},null,2));
