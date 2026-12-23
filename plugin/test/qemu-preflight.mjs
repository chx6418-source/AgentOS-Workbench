import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import {pathToFileURL} from 'node:url';
export async function runQemuPreflightTests(test){
  if (process.platform === 'win32') {
    await test('QEMU: failed stop does not report success', async () => {
      const {createQemuBackend}=await import('../server/backends/qemu.js');
      const calls=[];
      const backend=createQemuBackend({registry:{},spawnDetached(){throw Error('must not launch');},
        runImpl:async argv=>{calls.push(argv);return {code:1,stdout:'',stderr:'fixture failure'};}});
      await assert.rejects(()=>backend.stop({id:'fixture',pid:12345}),{code:'GUEST_STOP_FAILED'});
      assert.equal(calls.length,1);
    });
  }
  await test('QEMU: disk deletion errors are reported to the caller', async () => {
    const {createQemuBackend}=await import('../server/backends/qemu.js');
    const backend=createQemuBackend({registry:{},spawnDetached(){throw Error('must not launch');}});
    const original=fs.rmSync;
    const disk='fixture-only-never-delete.qcow2';
    fs.rmSync=(file,...args)=>{
      if(file===disk) throw Object.assign(Error('fixture busy'),{code:'EBUSY'});
      throw Error('unexpected file deletion');
    };
    try { await assert.rejects(()=>backend.delete({id:'fixture',diskFile:disk}),{code:'EBUSY'}); }
    finally { fs.rmSync=original; }
  });
  await test('QEMU: interrupted creation is refused before launch even when a base image exists',async()=>{
    const {createQemuBackend}=await import('../server/backends/qemu.js');
    const home=fs.mkdtempSync(path.join(os.tmpdir(),'agentos-incomplete-'));const base=path.join(home,'base.qcow2');fs.writeFileSync(base,'downloaded prefix');
    let launches=0;const backend=createQemuBackend({registry:{},whichImpl:s=>s,spawnDetached(){launches++;throw Error('must not launch');}});
    const env={id:'debian-incomplete',kind:'cloud',status:'error',storageDir:home,baseImageFile:base,diskFile:path.join(home,'missing.qcow2'),seedFile:path.join(home,'seed.iso'),keyFile:path.join(home,'key')};
    await assert.rejects(()=>backend.start(env),{code:'BOOT_ARTIFACT_MISSING'});assert.equal(launches,0);assert.equal(env.sshPort,undefined);assert.equal(fs.readFileSync(base,'utf8'),'downloaded prefix');
  });
  await test('QEMU: missing cloud initialization media preserves the system disk and does not launch',async()=>{
    const {createQemuBackend}=await import('../server/backends/qemu.js');const home=fs.mkdtempSync(path.join(os.tmpdir(),'agentos-missing-seed-'));const disk=path.join(home,'disk.qcow2');fs.writeFileSync(disk,'existing system data');
    let launched=false;const backend=createQemuBackend({registry:{},spawnDetached(){launched=true;throw Error('must not launch');}});
    await assert.rejects(()=>backend.start({kind:'cloud',diskFile:disk,seedFile:path.join(home,'missing.iso'),keyFile:path.join(home,'key')}),{code:'BOOT_ARTIFACT_MISSING'});
    assert.equal(launched,false);assert.equal(fs.readFileSync(disk,'utf8'),'existing system data');
  });
  await test('download: interrupted response body resumes at received bytes and verifies the complete image',async()=>{
    const {downloadToFile}=await import('../server/util.js');const data=Buffer.alloc(32768,0x5a);const ranges=[];
    const server=http.createServer((req,res)=>{
      ranges.push(req.headers.range||null);
      if(ranges.length===1){res.writeHead(200,{'Content-Length':data.length});res.write(data.subarray(0,4096));setTimeout(()=>res.destroy(),50);}
      else{res.writeHead(206,{'Content-Length':data.length-4096,'Content-Range':`bytes 4096-${data.length-1}/${data.length}`});res.end(data.subarray(4096));}
    });
    await new Promise(r=>server.listen(0,'127.0.0.1',r));
    const file=path.join(fs.mkdtempSync(path.join(os.tmpdir(),'agentos-body-retry-')),'image.qcow2');
    try{await downloadToFile(`http://127.0.0.1:${server.address().port}/image.qcow2`,file,{sha256:crypto.createHash('sha256').update(data).digest('hex'),attempts:2});assert.deepEqual(ranges,[null,'bytes=4096-']);assert.deepEqual(fs.readFileSync(file),data);}
    finally{await new Promise(r=>server.close(r));}
  });
}
if(import.meta.url===pathToFileURL(process.argv[1]||'').href){let failed=0;await runQemuPreflightTests(async(name,fn)=>{try{await fn();console.log('PASS',name);}catch(e){failed++;console.error('FAIL',name,e);}});process.exitCode=failed?1:0;}
