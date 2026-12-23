import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import {pathToFileURL} from 'node:url';

export async function runDisplayTests(test) {
  await test('Desktop: revoking permission during channel readiness prevents viewer launch',async()=>{
    const {createDesktopViewer}=await import('../server/desktop-viewer.js');
    let allowed=true,launched=false;
    const viewer=createDesktopViewer({waitImpl:async()=>{allowed=false;},spawnImpl:()=>{launched=true;throw Error('must not launch');}});
    await assert.rejects(()=>viewer.open({port:5999,password:'abcdEF12'},{authorize:()=>allowed}),{code:'APPROVAL_REQUIRED'});
    assert.equal(launched,false);
  });
  await test('Desktop: viewer disables clipboard and pointer throttling, keeping password out of argv and result',async()=>{
    const module=await import('../server/desktop-viewer.js');
    assert.equal(typeof module.createDesktopViewer,'function');
    let launch;
    const viewer=module.createDesktopViewer({waitImpl:async()=>{},spawnImpl:(file,args,options)=>{
      launch={file,args,options};const child=new EventEmitter();child.pid=123;child.unref=()=>{};queueMicrotask(()=>child.emit('spawn'));return child;
    }});
    const result=await viewer.open({port:5999,password:'abcdEF12'});
    assert.ok(launch.args.includes('-PointerEventInterval=0'));
    assert.ok(launch.args.includes('-CursorType=System'));assert.ok(launch.args.includes('-AlwaysCursor=1'));
    assert.ok(launch.args.includes('-AcceptClipboard=0'));assert.ok(launch.args.includes('-SendClipboard=0'));
    assert.equal(launch.args.at(-1),'127.0.0.1::5999');assert.equal(launch.options.shell,false);
    assert.equal(launch.options.env.VNC_PASSWORD,'abcdEF12');
    assert.equal(launch.options.env.__COMPAT_LAYER,'HIGHDPIAWARE','viewer must avoid Windows bitmap DPI enlargement');
    assert.equal(JSON.stringify([launch.args,result]).includes('abcdEF12'),false);
    for(const value of [{port:5900,password:'abcdEF12'},{port:5999,password:'not-eight-chars'},{port:5999,password:'abcdEF12',host:'0.0.0.0'}])await assert.rejects(()=>viewer.open(value));
  });
  await test('Desktop: missing or tampered portable viewer cannot be executed',async()=>{
    const {createDesktopViewer}=await import('../server/desktop-viewer.js');
    const folder=fs.mkdtempSync(path.join(os.tmpdir(),'agentos-viewer-'));
    const file=path.join(folder,'viewer.exe');let launched=false;
    const viewer=createDesktopViewer({viewerPath:file,spawnImpl:()=>{launched=true;throw Error('must not launch');}});
    await assert.rejects(()=>viewer.open({port:5999,password:'abcdEF12'}),{code:'VIEWER_UNAVAILABLE'});
    fs.writeFileSync(file,'tampered executable');
    await assert.rejects(()=>viewer.open({port:5999,password:'abcdEF12'}),{code:'VIEWER_UNAVAILABLE'});assert.equal(launched,false);
  });
}
if(import.meta.url===pathToFileURL(process.argv[1]||'').href){let failed=0;await runDisplayTests(async(name,fn)=>{try{await fn();console.log('PASS',name);}catch(e){failed++;console.error('FAIL',name,e);}});process.exitCode=failed?1:0;}
