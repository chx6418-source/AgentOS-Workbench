import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createQemuBackend} from '../server/backends/qemu.js';
import {createUnmanagedPolicy} from '../server/policy.js';
import * as windowsGuest from '../server/windows-guest.js';

const root = fileURLToPath(new URL('../', import.meta.url));
export async function runWindowsConnectionTests(test) {
  await test('MCP registration: generic, Claude and DSH preserve the same explicit VM privilege scope',()=>{
    const temp=fs.mkdtempSync(path.join(os.tmpdir(),'agentos-all-clients-'));
    const dsh=path.join(temp,'dsh'),appData=path.join(temp,'AppData'),codex=path.join(temp,'codex');
    const patch=path.join(dsh,'profiles','web','cordis.patch.yml');fs.mkdirSync(path.dirname(patch),{recursive:true});fs.writeFileSync(patch,'# existing configuration\n');
    fs.mkdirSync(path.join(appData,'Claude'),{recursive:true});fs.writeFileSync(path.join(appData,'Claude','claude_desktop_config.json'),JSON.stringify({mcpServers:{existing:{command:'preserve-me'}}}));
    const args=['--home',path.join(temp,'Guest'),'--env-id','old-windows','--env-id','new-windows','--transfer-root',temp,'--allow-unmanaged-root'];
    const env={...process.env,CODEX_HOME:codex,APPDATA:appData};
    const all=spawnSync(process.execPath,[path.join(root,'install.mjs'),'--target','all','--dsh-home',dsh,...args],{env,encoding:'utf8',windowsHide:true});assert.equal(all.status,0,all.stderr);
    const claude=JSON.parse(fs.readFileSync(path.join(appData,'Claude','claude_desktop_config.json')));assert.equal(claude.mcpServers.existing.command,'preserve-me');
    const common=claude.mcpServers.agentos.env;assert.equal(common.AGENTOS_UNMANAGED_ALLOW_ROOT,'1');assert.equal(common.AGENTOS_ALLOWED_ENV_IDS,'old-windows,new-windows');assert.equal(common.AGENTOS_TRANSFER_ROOT,temp);
    const dshText=fs.readFileSync(patch,'utf8');assert.ok(dshText.startsWith('# existing configuration'));for(const value of Object.values(common))assert.ok(dshText.includes(value.replaceAll("'","''")));
    const generic=spawnSync(process.execPath,[path.join(root,'install.mjs'),'--target','generic',...args],{env,encoding:'utf8',windowsHide:true});assert.equal(generic.status,0,generic.stderr);assert.deepEqual(JSON.parse(generic.stdout.match(/\{[\s\S]*\}/)[0]).env,common);assert.doesNotMatch(generic.stdout,/claude mcp add agentos --/,'do not emit a shortcut that drops the env settings');
  });
  await test('Windows owner handoff: setup CD is ejected before persisting a ready connection',async()=>{
    assert.equal(typeof windowsGuest.finishWindowsAttach,'function','owner handoff must remove private setup media');
    const events=[];const env={id:'windows-test',sshPort:22345};
    const registry={update:async(id,patch)=>{events.push('ready');assert.equal(patch.setupMediaMounted,false);}};
    const backend={attach:async()=>{events.push('verified');return {sshReady:true,sshIdentity:{administrator:false}};},ejectInstallationMedia:async()=>{events.push('ejected');return {installationMediaAttached:false};}};
    await windowsGuest.finishWindowsAttach({registry,backend,env,connection:{setupIso:'D:/private/setup.iso'}});
    assert.deepEqual(events,['verified','ejected','ready']);
    events.length=0;backend.ejectInstallationMedia=async()=>{throw Error('media locked');};
    await assert.rejects(windowsGuest.finishWindowsAttach({registry,backend,env,connection:{setupIso:'D:/private/setup.iso'}}),/media locked/);
    assert.deepEqual(events,['verified'],'do not mark SSH ready if setup media stays mounted');
  });
  await test('Codex Guest scope: permission for one VM does not authorize other VMs or creation',()=>{
    const policy=createUnmanagedPolicy({allowRoot:true,allowedEnvIds:['windows-test']});
    policy.check('agentos_exec',{id:'windows-test'});
    assert.throws(()=>policy.check('agentos_exec',{id:'unrelated'}),e=>e.code==='ENV_OUT_OF_SCOPE');
    assert.throws(()=>policy.check('agentos_env_create',{}),e=>e.code==='ENV_OUT_OF_SCOPE');
    assert.throws(()=>policy.check('agentos_env_create',{id:'windows-test'}),e=>e.code==='ENV_OUT_OF_SCOPE');
    assert.throws(()=>policy.check('agentos_env_attach',{id:'windows-test',sshPort:22}),e=>e.code==='ENV_OUT_OF_SCOPE');
  });
  await test('Codex registration: real parser accepts home and opt-in without converting permission to a path', () => {
    const home=fs.mkdtempSync(path.join(os.tmpdir(),'agentos-codex-toml-'));
    fs.writeFileSync(path.join(home,'config.toml'),'[mcp_servers.existing]\ncommand="existing-server"\n');
    const install=spawnSync(process.execPath,[path.join(root,'install.mjs'),'--target','codex','--home',path.join(home,'Guest 中文'),'--env-id','windows-test','--transfer-root',home,'--allow-unmanaged-root'],{env:{...process.env,CODEX_HOME:home},encoding:'utf8',windowsHide:true});
    assert.equal(install.status,0,install.stderr);
    const text=fs.readFileSync(path.join(home,'config.toml'),'utf8');
    assert.match(text,/AGENTOS_UNMANAGED_ALLOW_ROOT\s*=\s*"1"/,'permission must remain a literal string in valid TOML');
    assert.match(text,/AGENTOS_ALLOWED_ENV_IDS\s*=\s*"windows-test"/,'scope must reach the registered server');
    const enabled=JSON.parse(text.match(/^enabled_tools\s*=\s*(.+)$/m)[1]);
    for(const name of ['agentos_control_status','agentos_runtime_status','agentos_desktop_screenshot','agentos_desktop_input'])assert.ok(enabled.includes(name),`registered Codex must expose ${name}`);
    // Use Codex's own parser if this developer environment supplies it.
    const parsed=spawnSync('codex',['mcp','list','--json'],{env:{...process.env,CODEX_HOME:home},encoding:'utf8',windowsHide:true});
    if(parsed.error?.code==='ENOENT') return;
    assert.equal(parsed.status,0,parsed.stderr);
    const entries=JSON.parse(parsed.stdout); const agentos=entries.find(v=>v.name==='agentos');
    assert.ok(agentos,parsed.stdout); assert.ok(entries.some(v=>v.name==='existing'));
    assert.equal(agentos.transport.env.AGENTOS_UNMANAGED_ALLOW_ROOT,'1');
    assert.equal(agentos.transport.env.AGENTOS_HOME,path.join(home,'Guest 中文'));
    assert.equal(agentos.transport.env.AGENTOS_TRANSFER_ROOT,home);
  });
  await test('Codex registration: explicit repeated VM IDs preserve both grants without opening other VMs',()=>{
    const home=fs.mkdtempSync(path.join(os.tmpdir(),'agentos-codex-scope-'));
    const args=[path.join(root,'install.mjs'),'--target','codex','--env-id','old-windows','--env-id','new-windows','--allow-unmanaged-root'];
    const r=spawnSync(process.execPath,args,{env:{...process.env,CODEX_HOME:home},encoding:'utf8',windowsHide:true});assert.equal(r.status,0,r.stderr);
    const text=fs.readFileSync(path.join(home,'config.toml'),'utf8');const ids=JSON.parse(text.match(/^AGENTOS_ALLOWED_ENV_IDS\s*=\s*(.+)$/m)[1]).split(',');assert.deepEqual(ids,['old-windows','new-windows']);
    const policy=createUnmanagedPolicy({allowRoot:true,allowedEnvIds:ids});for(const id of ids)policy.check('agentos_desktop_input',{id});assert.throws(()=>policy.check('agentos_exec',{id:'unrelated'}),{code:'ENV_OUT_OF_SCOPE'});
  });
  await test('Windows connection media: prepares real keys and parseable setup without changing the VM registry',()=>{
    if(process.platform!=='win32')return;
    const home=fs.mkdtempSync(path.join(os.tmpdir(),'agentos-media-test-'));
    const registry=JSON.stringify({version:1,environments:[{id:'windows-test',backend:'qemu',kind:'guided',image:'qemu-windows-11-eval',sshPort:22345,status:'stopped'}]});
    fs.writeFileSync(path.join(home,'registry.json'),registry);
    const output=path.join(home,'connection');
    const result=spawnSync(process.execPath,[path.join(root,'scripts','prepare-windows-connection.mjs'),'--id','windows-test','--home',home,'--output',output],{encoding:'utf8',windowsHide:true,timeout:30000});
    assert.equal(result.status,0,result.stderr);
    assert.equal(fs.readFileSync(path.join(home,'registry.json'),'utf8'),registry);
    const connection=JSON.parse(fs.readFileSync(path.join(output,'connection.json'),'utf8'));
    assert.equal(connection.preparedOnly,true);assert.equal(connection.guestSetup,'NOT_RUN');
    assert.match(fs.readFileSync(connection.knownHostsFile,'utf8'),/^agentos-windows-test ssh-ed25519 /);
    const iso=fs.readFileSync(connection.setupIso);assert.equal(iso.toString('ascii',32769,32774),'CD001');
    const ps=path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
    const setup=path.join(output,'guest-media','SETUP.PS1');
    const parsed=spawnSync(ps,['-NoProfile','-NonInteractive','-Command',"$t=$null;$e=$null;[void][Management.Automation.Language.Parser]::ParseFile($env:AGENTOS_TEST_SETUP,[ref]$t,[ref]$e);if($e.Count){$e | Out-String | Write-Error;exit 1}"],{env:{...process.env,AGENTOS_TEST_SETUP:setup},encoding:'utf8',windowsHide:true,timeout:30000});
    assert.equal(parsed.status,0,parsed.stderr);
    const planned=spawnSync(ps,['-NoProfile','-NonInteractive','-ExecutionPolicy','RemoteSigned','-File',setup],{encoding:'utf8',windowsHide:true,timeout:30000});
    assert.equal(planned.status,0,planned.stderr);assert.match(planned.stdout,/No changes made/);
    const connectionFile=path.join(output,'connection.json');
    const status=spawnSync(process.execPath,[path.join(root,'scripts','windows-connection-owner.mjs'),'--connection',connectionFile],{encoding:'utf8',windowsHide:true,timeout:30000});
    assert.equal(status.status,0,status.stderr);assert.equal(JSON.parse(status.stdout).guestState,'NOT_PROBED_OFFLINE_STATUS');
    const refused=spawnSync(process.execPath,[path.join(root,'scripts','windows-connection-owner.mjs'),'--connection',connectionFile,'--action','start-setup'],{encoding:'utf8',windowsHide:true,timeout:30000});
    assert.notEqual(refused.status,0);assert.match(refused.stderr,/Requires --confirm-start/);
    assert.equal(fs.readFileSync(path.join(home,'registry.json'),'utf8'),registry);
  });

  function fixture(runImpl) {
    const home=fs.mkdtempSync(path.join(os.tmpdir(),'agentos-win-ssh-'));
    const key=path.join(home,'key');const known=path.join(home,'known_hosts');
    fs.writeFileSync(key,'test transport fixture');fs.writeFileSync(known,'test host fixture');
    const env={id:'windows-test',backend:'qemu',kind:'guided',image:'qemu-windows-11-eval',diskFile:path.join(home,'disk.qcow2'),guestOs:'windows',sshUser:'agentos-lab',sshPort:22345,keyFile:key,knownHostsFile:known,sshReady:true};
    const backend=createQemuBackend({registry:{home,paths:{}},transferRoot:home,whichImpl:n=>n,spawnDetached:()=>{},runImpl});
    return {home,env,backend};
  }
  await test('Windows attach: failed authentication cannot mark a Guest ready',async()=>{
    const {env,backend}=fixture(async()=>({code:255,stdout:'',stderr:'Permission denied (publickey).'}));
    await assert.rejects(backend.attach(env,{sshPort:env.sshPort,guestOs:'windows',sshUser:env.sshUser,keyFile:env.keyFile,knownHostsFile:env.knownHostsFile}),e=>e.code==='SSH_NOT_READY');
  });
  await test('Windows attach: requires actual Windows identity, not just exit zero',async()=>{
    const {env,backend}=fixture(async()=>({code:0,stdout:'not a Windows identity',stderr:''}));
    await assert.rejects(backend.attach(env,{sshPort:env.sshPort,guestOs:'windows',sshUser:env.sshUser,keyFile:env.keyFile,knownHostsFile:env.knownHostsFile}),e=>e.code==='SSH_IDENTITY_MISMATCH');
  });
  await test('Windows attach: cannot downgrade OS or replace the owned port',async()=>{
    const {env,backend}=fixture(async()=>{throw Error('must not call SSH');});
    await assert.rejects(backend.attach(env,{sshPort:env.sshPort,guestOs:'linux'}),e=>e.code==='INVALID_GUEST_OS');
    await assert.rejects(backend.attach(env,{sshPort:22,guestOs:'windows'}),e=>e.code==='INVALID_PORT');
  });
  await test('Windows exec: uses configured account and pinned host with no password prompts',async()=>{
    let argv;
    const {env,backend}=fixture(async a=>{argv=a;return {code:0,stdout:'ok',stderr:''};});
    assert.equal((await backend.exec(env,'Write-Output "ok"')).stdout,'ok');
    assert.ok(argv.includes('agentos-lab@127.0.0.1'),JSON.stringify(argv));
    assert.ok(argv.includes('StrictHostKeyChecking=yes'));
    assert.ok(argv.includes('IdentitiesOnly=yes'));
    assert.match(argv.at(-1),/^powershell\.exe .* -EncodedCommand [A-Za-z0-9+/=]+$/);
  });
  await test('Windows binary transfer: host files stay inside the configured transfer root',async()=>{
    const {env,backend}=fixture(async()=>{throw Error('transport must not be reached');});
    assert.equal(typeof backend.uploadFile,'function','QEMU requires a binary transfer API');
    await assert.rejects(backend.uploadFile(env,path.join(os.tmpdir(),'outside-secret.txt'),'C:/lab/x'),e=>e.code==='TRANSFER_PATH_DENIED');
    await assert.rejects(backend.downloadFile(env,'C:/lab/x',path.join(os.tmpdir(),'outside.txt')),e=>e.code==='TRANSFER_PATH_DENIED');
  });
  await test('Windows binary transfer: staging preserves prior results and batch injection is rejected',async()=>{
    let calls=0;const binary=Buffer.from([0,255,128,13,10,42]);
    const {home,env,backend}=fixture(async(argv,options)=>{
      calls++; assert.equal(argv[0],'sftp');assert.ok(argv.includes('-P'));assert.ok(argv.includes('HostKeyAlias=agentos-windows-test'));
      const match=/^get "C:\/lab\/result.bin" "([^"]+)"\n$/.exec(options.input);assert.ok(match,options.input);
      fs.writeFileSync(match[1],binary);return {code:0,stdout:'',stderr:''};
    });
    const local=path.join(home,'result.bin');
    assert.equal((await backend.downloadFile(env,'C:/lab/result.bin',local)).bytes,6);
    assert.deepEqual(fs.readFileSync(local),binary);assert.equal(calls,1);
    await assert.rejects(backend.downloadFile(env,'C:/lab/result.bin',local),e=>e.code==='TRANSFER_EXISTS');
    await assert.rejects(backend.uploadFile(env,local,'C:/lab/x\n!whoami'),e=>e.code==='INVALID_TRANSFER_PATH');
    assert.equal(calls,1);assert.equal(fs.readdirSync(home).some(n=>n.includes('agentos-part')),false);
  });
  await test('Windows text writes: use SFTP for large UTF-8 content and clean owned staging',async()=>{
    if(process.platform!=='win32')return;
    let staging;
    const {home,env,backend}=fixture(async(argv,options)=>{
      if(argv[0]==='ssh')return {code:0,stdout:'',stderr:''};
      assert.equal(argv[0],'sftp','PowerShell stdin hangs for large content over actual Windows SSH');
      assert.ok(argv.includes('StrictHostKeyChecking=yes'));assert.ok(argv.includes('agentos-lab@127.0.0.1'));
      const match=/^put "([^"]+)" "([^"]+)"\n$/.exec(options.input);assert.ok(match);
      staging=match[1];assert.equal(path.resolve(match[2]),path.resolve(file));
      fs.copyFileSync(staging,file);return {code:0,stdout:'',stderr:''};
    });
    const file=path.join(home,"多行 ' $() 内容.txt"),content='中文 😀\r\n\t$env:USERPROFILE\n'.repeat(2048);
    assert.equal((await backend.writeFile(env,file,content)).bytes,Buffer.byteLength(content));
    assert.equal(fs.readFileSync(file,'utf8'),content);
    assert.equal(fs.existsSync(staging),false);assert.equal(fs.existsSync(path.dirname(staging)),false);
    assert.equal((await backend.writeFile(env,file,'')).bytes,0);
    assert.equal(fs.readFileSync(file).length,0);
  });
  await test('Windows text writes: clean staging on failure and reject SFTP batch injection',async()=>{
    if(process.platform!=='win32')return;
    let staging,calls=0;
    const {home,env,backend}=fixture(async(argv,options)=>{
      if(argv[0]==='ssh')return {code:0,stdout:'',stderr:''};
      calls++;assert.equal(argv[0],'sftp');staging=/^put "([^"]+)"/.exec(options.input)[1];
      assert.equal(fs.readFileSync(staging,'utf8'),'new content');return {code:255,stdout:'',stderr:'connection closed'};
    });
    const file=path.join(home,'keep.txt');fs.writeFileSync(file,'keep existing content');
    await assert.rejects(backend.writeFile(env,file,'new content'),error=>error.code==='FILE_WRITE_FAILED');
    assert.equal(fs.existsSync(staging),false);assert.equal(fs.existsSync(path.dirname(staging)),false);
    assert.equal(fs.readFileSync(file,'utf8'),'keep existing content');
    for(const bad of ['C:/x\n!whoami','C:/wild*.txt','C:/quoted".txt'])await assert.rejects(backend.writeFile(env,bad,'content'),error=>error.code==='INVALID_TRANSFER_PATH');
    assert.equal(calls,1);
  });
  await test('Windows text writes: an existing directory must not overwrite a child named content.txt',async()=>{
    if(process.platform!=='win32')return;
    const ps=path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');let transfers=0;
    const {home,env,backend}=fixture(async(argv,options)=>{
      if(argv[0]==='sftp'){
        transfers++;const match=/^put "([^"]+)" "([^"]+)"\n$/.exec(options.input);assert.ok(match);
        // Match OpenSSH's directory destination behavior, not copyFileSync's.
        fs.copyFileSync(match[1],path.join(match[2],path.basename(match[1])));return {code:0,stdout:'',stderr:''};
      }
      const match=/ -EncodedCommand ([A-Za-z0-9+/=]+)$/.exec(argv.at(-1));assert.ok(match);
      const result=spawnSync(ps,['-NoProfile','-NonInteractive','-EncodedCommand',match[1]],{encoding:'utf8',windowsHide:true,timeout:30000});if(result.error)throw result.error;
      return {code:result.status,stdout:result.stdout,stderr:result.stderr};
    });
    const keep=path.join(home,'content.txt');fs.writeFileSync(keep,'keep existing content');
    await assert.rejects(backend.writeFile(env,home,'new content'),error=>error.code==='FILE_WRITE_FAILED');
    assert.equal(transfers,0);assert.equal(fs.readFileSync(keep,'utf8'),'keep existing content');
  });
  await test('Windows file operations: SFTP staging and actual PowerShell reads preserve Unicode and literal paths',async()=>{
    if(process.platform!=='win32')return;
    const ps=path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
    const {home,env,backend}=fixture(async(argv,options)=>{
      if(argv[0]==='sftp'){
        const match=/^put "([^"]+)" "([^"]+)"\n$/.exec(options.input);assert.ok(match);
        fs.copyFileSync(match[1],match[2]);return {code:0,stdout:'',stderr:''};
      }
      const match=/ -EncodedCommand ([A-Za-z0-9+/=]+)$/.exec(argv.at(-1));
      assert.ok(match,'Windows Guest must receive encoded PowerShell, not Linux commands');
      const result=spawnSync(ps,['-NoProfile','-NonInteractive','-EncodedCommand',match[1]],{encoding:'utf8',input:options.input??undefined,windowsHide:true,timeout:30000});
      if(result.error)throw result.error;
      return {code:result.status,stdout:result.stdout,stderr:result.stderr};
    });
    const file=path.join(home,"验收 ' $() 文件.txt");const content='中文内容\n$env:USERPROFILE `whoami` \' "\r\n';
    assert.equal((await backend.writeFile(env,file,content)).bytes,Buffer.byteLength(content));
    assert.equal(fs.readFileSync(file,'utf8'),content);
    assert.equal(await backend.readFile(env,file),content);
    assert.match(await backend.listFiles(env,home),/验收/);
    assert.equal((await backend.exec(env,'exit 7')).code,7);
    assert.equal((await backend.exec(env,"throw 'intentional failure'")).code,1);
  });
}

if(process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  let failed=0;await runWindowsConnectionTests(async(name,fn)=>{try{await fn();console.log(`PASS ${name}`);}catch(e){failed++;console.error(`FAIL ${name}\n${e.stack}`);}});process.exitCode=failed?1:0;
}
