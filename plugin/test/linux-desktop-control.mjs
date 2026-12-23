import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';

const PNG='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5ZsAAAAASUVORK5CYII=';
const ready={id:'debian-test',backend:'qemu',kind:'cloud',image:'qemu-debian-12',linuxDesktop:'xfce',desktopState:'ready'};
const guestScript=command=>command.match(/'\/bin\/sh' '-c' ('[\s\S]*')$/)[1].slice(1,-1).replaceAll("'\\''","'");

export async function runLinuxDesktopControlTests(test){
  async function fixture(response={code:0,stdout:'',stderr:''}){
    const {createLinuxDesktopControl}=await import('../server/linux-desktop-control.js');
    const calls=[];
    const control=createLinuxDesktopControl({async exec(env,command,options){calls.push({env,command,options});return response;}});
    return {control,calls};
  }

  await test('Linux desktop control: unavailable or managed desktops fail before Guest execution',async()=>{
    const f=await fixture();
    for(const env of [null,{}, {...ready,id:"vm';exit 0"}, {...ready,backend:'docker'}, {...ready,kind:'guided'}, {...ready,image:'qemu-fedora-40'}, {...ready,linuxDesktop:null}, {...ready,desktopState:'installing'}, {...ready,managedOwner:{namespace:'core'}}]){
      await assert.rejects(()=>f.control.screenshot(env));
      await assert.rejects(()=>f.control.input(env,{action:'move',x:0,y:0}));
    }
    assert.equal(f.calls.length,0);
  });

  await test('Linux desktop control: malformed actions and unbounded inputs never execute',async()=>{
    const f=await fixture();
    const invalid=[null,[],{}, {action:'exec',command:'id'}, {action:'move',x:-1,y:0}, {action:'move',x:8192,y:0}, {action:'move',x:1.5,y:0}, {action:'move',x:'1',y:0}, {action:'move',x:1,y:NaN}, {action:'move',x:1}, {action:'move',x:1,y:1,key:'ret'}, {action:'click',x:1,y:1,button:'4'}, {action:'click',x:1,y:1,button:2}, {action:'scroll',delta:0}, {action:'scroll',delta:21}, {action:'scroll',delta:-21}, {action:'scroll',delta:1.5}, {action:'scroll',delta:1,x:1}, {action:'text',text:''}, {action:'text',text:'a\0b'}, {action:'text',text:'a\u001bb'}, {action:'text',text:'a'.repeat(8193)}, {action:'text',text:'你'.repeat(6000)}, {action:'key',key:'ctrl+a; exec id'}, {action:'key',key:'keydown'}, {action:'key',key:'exec'}, {action:'key',key:'--window'}, {action:'key',key:'ctrl+ctrl+a'}, {action:'key',key:'ctrl+a+b'}, {action:'key',key:'Hyper_L+a'}, {action:'key',key:'ctrl+shift+alt+meta_l+a'}, {action:'key',key:'a'.repeat(61)}];
    for(const input of invalid)await assert.rejects(()=>f.control.input(ready,input),error=>error.code==='INVALID_DESKTOP_INPUT',JSON.stringify(input));
    assert.equal(f.calls.length,0);
  });

  await test('Linux desktop control: quoted Unicode text remains stdin and runs in the ordinary Xfce session',async()=>{
    const f=await fixture();
    const text="Owner's \"quoted\" $(touch /tmp/injected) `id` \\ $HOME\n中文\t--window 1";
    const result=await f.control.input(ready,{action:'text',text});
    assert.deepEqual(result,{action:'text',bytes:Buffer.byteLength(text)});
    assert.equal(f.calls.length,1);
    const {env,command,options}=f.calls[0];
    assert.equal(env,ready);
    assert.equal(options.input,text);
    assert.equal(command.includes(text),false);
    assert.equal(command.includes('/tmp/injected'),false);
    assert.match(command,/'-u' 'agentos-desktop'/);
    assert.match(command,/'DISPLAY=:1'/);
    assert.match(command,/'XAUTHORITY=\/home\/agentos-desktop\/\.Xauthority'/);
    assert.match(command,/'HOME=\/home\/agentos-desktop'/);
    assert.match(command,/xdotool/);
    assert.match(command,/--file/);
    assert.match(command,/--clearmodifiers/);
    assert.match(guestScript(command),/exec '\/usr\/bin\/xdotool' 'type' '--clearmodifiers' '--delay' '1' '--file' '-'/);
    assert.doesNotMatch(command,/xclip|xsel|clipboard|sudo/);
    assert.ok(options.timeoutMs>=1000&&options.timeoutMs<=30000);
  });

  await test('Linux desktop control: pointer actions retain pixel coordinates and canonical button mapping',async()=>{
    const f=await fixture();
    assert.deepEqual(await f.control.input(ready,{action:'move',x:31,y:47}),{action:'move',x:31,y:47});
    assert.deepEqual(await f.control.input(ready,{action:'click',x:32,y:48,button:'right'}),{action:'click',x:32,y:48,button:'right'});
    assert.deepEqual(await f.control.input(ready,{action:'click',x:0,y:0,button:'middle'}),{action:'click',x:0,y:0,button:'middle'});
    assert.deepEqual(await f.control.input(ready,{action:'click',x:1,y:2}),{action:'click',x:1,y:2,button:'left'});
    for(const call of f.calls){assert.match(call.command,/getdisplaygeometry/);assert.match(call.command,/mousemove/);assert.equal(call.options.input,null);}
    assert.match(f.calls[1].command,/click/);
    assert.match(guestScript(f.calls[1].command),/exec '\/usr\/bin\/xdotool' 'click' '--clearmodifiers' '3'/);
    assert.match(guestScript(f.calls[2].command),/exec '\/usr\/bin\/xdotool' 'click' '--clearmodifiers' '2'/);
  });

  await test('Linux desktop control: keyboard chords accept only bounded modifier and key combinations',async()=>{
    const f=await fixture();
    for(const key of ['ctrl+shift+s','ret','f12','ctrl+a','alt+tab','meta_l+left','pgdn','spc','esc','minus','meta_l']){
      const result=await f.control.input(ready,{action:'key',key});
      assert.equal(result.action,'key');
    }
    assert.match(f.calls[0].command,/ctrl\+shift\+s/);
    assert.match(f.calls[3].command,/ctrl\+a/);
    assert.match(guestScript(f.calls[1].command),/'key' '--clearmodifiers' 'Return'/);
    assert.match(guestScript(f.calls[7].command),/'key' '--clearmodifiers' 'space'/);
    assert.match(guestScript(f.calls[8].command),/'key' '--clearmodifiers' 'Escape'/);
    assert.match(guestScript(f.calls[10].command),/'key' '--clearmodifiers' 'Super_L'/);
    assert.equal(f.calls.every(c=>c.options.input===null),true);
  });

  await test('Linux desktop control: inherited object properties cannot become X key names or modifiers',async()=>{
    const f=await fixture();
    for(const key of ['__proto__','constructor','ctrl+constructor','__proto__+a']){
      await assert.rejects(()=>f.control.input(ready,{action:'key',key}),error=>error.code==='INVALID_DESKTOP_INPUT');
    }
    await assert.rejects(()=>f.control.input(ready,{action:['scroll'],delta:1}),error=>error.code==='INVALID_DESKTOP_INPUT');
    assert.equal(f.calls.length,0);
  });

  await test('Linux desktop control: scroll direction and bounded repeat count reach Guest without shell data',async()=>{
    const f=await fixture();
    assert.deepEqual(await f.control.input(ready,{action:'scroll',delta:3,x:10,y:20}),{action:'scroll',delta:3,x:10,y:20});
    assert.deepEqual(await f.control.input(ready,{action:'scroll',delta:-2}),{action:'scroll',delta:-2});
    for(const {command} of f.calls)assert.match(command,/--repeat/);
    assert.match(f.calls[0].command,/mousemove/);
    assert.doesNotMatch(f.calls[1].command,/mousemove/);
    assert.match(guestScript(f.calls[0].command),/'--repeat' '3' '--delay' '40' '4'/);
    assert.match(guestScript(f.calls[1].command),/'--repeat' '2' '--delay' '40' '5'/);
  });

  await test('Linux desktop control: validated PNG returns bounded image metadata',async()=>{
    const f=await fixture({code:0,stdout:`AGENTOS_DESKTOP_PNG\n${PNG}\n`,stderr:''});
    const result=await f.control.screenshot(ready);
    assert.deepEqual(result,{mimeType:'image/png',data:PNG,bytes:68,width:1,height:1});
    const {command,options}=f.calls[0];
    assert.equal(options.maxOutputBytes,8*1024*1024);
    assert.equal(options.input,null);
    assert.match(command,/mktemp/);
    assert.match(command,/agentos-desktop-capture/);
    assert.match(command,/umask 077/);
    assert.match(command,/trap/);
    assert.match(command,/rmdir/);
    assert.match(command,/scrot/);
    assert.match(command,/'-u' 'agentos-desktop'/);
    assert.match(command,/'DISPLAY=:1'/);
    assert.doesNotMatch(command,/rm -r/);
  });

  await test('Linux desktop control: corrupt or incomplete screenshot output never becomes image content',async()=>{
    const invalidPng=Buffer.from(PNG,'base64');invalidPng[0]=0;
    const badDimensions=Buffer.from(PNG,'base64');badDimensions.writeUInt32BE(0,16);
    for(const stdout of ['', PNG, `notice\nAGENTOS_DESKTOP_PNG\n${PNG}`, 'AGENTOS_DESKTOP_PNG\n!not-base64!', `AGENTOS_DESKTOP_PNG\n${Buffer.from('not a png').toString('base64')}`, `AGENTOS_DESKTOP_PNG\n${invalidPng.toString('base64')}`, `AGENTOS_DESKTOP_PNG\n${badDimensions.toString('base64')}`, `AGENTOS_DESKTOP_PNG\n${Buffer.from(PNG,'base64').subarray(0,40).toString('base64')}`]){
      const f=await fixture({code:0,stdout,stderr:''});
      await assert.rejects(()=>f.control.screenshot(ready),error=>error.code==='INVALID_DESKTOP_SCREENSHOT');
    }
  });

  await test('Linux desktop control: screenshots larger than 3 MiB are rejected before returning image content',async()=>{
    const data=Buffer.alloc(3*1024*1024+1);Buffer.from(PNG,'base64').copy(data);
    const f=await fixture({code:0,stdout:`AGENTOS_DESKTOP_PNG\n${data.toString('base64')}\n`,stderr:''});
    await assert.rejects(()=>f.control.screenshot(ready),error=>error.code==='DESKTOP_SCREENSHOT_TOO_LARGE');
  });

  await test('Linux desktop control: legacy missing tools and Guest state failures produce clear errors',async()=>{
    for(const [code,want] of [[71,'DESKTOP_CONTROL_TOOLS_MISSING'],[72,'DESKTOP_NOT_READY'],[73,'DESKTOP_OWNER_MISMATCH'],[74,'DESKTOP_SCREENSHOT_TOO_LARGE'],[75,'DESKTOP_COORDINATES_OUT_OF_RANGE'],[1,'LINUX_DESKTOP_CONTROL_FAILED']]){
      const f=await fixture({code,stdout:'',stderr:'sensitive guest diagnostic'});
      await assert.rejects(()=>f.control.screenshot(ready),error=>{assert.equal(error.code,want);assert.equal(error.message.includes('sensitive'),false);if(code===71)assert.match(error.message,/scrot.*xdotool|xdotool.*scrot/);return true;});
      await assert.rejects(()=>f.control.input(ready,{action:'move',x:1,y:1}),error=>error.code===want);
    }
  });

  await test('Linux desktop control: backend timeouts and missing responses cannot report success',async()=>{
    const {createLinuxDesktopControl}=await import('../server/linux-desktop-control.js');
    const error=Object.assign(Error('timeout'),{code:'EXEC_TIMEOUT'});
    const control=createLinuxDesktopControl({async exec(){throw error;}});
    await assert.rejects(()=>control.input(ready,{action:'key',key:'ret'}),error);
    for(const response of [null,{}, {stdout:'',stderr:''}]){
      const f=await fixture(response);
      await assert.rejects(()=>f.control.input(ready,{action:'key',key:'ret'}),error=>error.code==='LINUX_DESKTOP_CONTROL_FAILED');
    }
  });
}

if(import.meta.url===pathToFileURL(process.argv[1]||'').href){
  let passed=0,failed=0;
  await runLinuxDesktopControlTests(async(name,fn)=>{try{await fn();passed++;console.log('PASS',name);}catch(error){failed++;console.error('FAIL',name,error.message);}});
  console.log(`Linux desktop control: PASS ${passed} / FAIL ${failed}`);
  process.exitCode=failed?1:0;
}
