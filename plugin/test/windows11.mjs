import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

export async function runWindows11Tests(test) {
  await test('Windows11: KVM exposes Windows clock and APIC optimizations while software fallback remains portable',async()=>{
    const {buildWindows11Args}=await import('../server/windows11.js');
    const vm={id:'win11-owned',diskFile:'/mnt/d/disk.qcow2',metaDir:'/mnt/d/standard',sshPort:23456};
    const accelerated=buildWindows11Args({...vm,accel:'kvm'}),fallback=buildWindows11Args(vm);
    const cpu=accelerated[accelerated.indexOf('-cpu')+1].split(',');
    assert.equal(cpu[0],'host');
    for(const feature of ['hv-relaxed','hv-vapic','hv-spinlocks=0x1fff','hv-time'])assert.ok(cpu.includes(feature),feature);
    assert.equal(fallback[fallback.indexOf('-cpu')+1],'max');
    assert.equal(fallback[fallback.indexOf('-accel')+1],'tcg,thread=multi');
  });
  await test('Windows11: explicit QXL uses an independent cursor device and Full HD without replacing default VGA',async()=>{
    const {buildWindows11Args}=await import('../server/windows11.js');
    const config={id:'win11-owned',diskFile:'/mnt/d/disk.qcow2',metaDir:'/mnt/d/standard',sshPort:23456};
    const qxl=buildWindows11Args({...config,graphics:'qxl'});
    assert.equal(qxl[qxl.indexOf('-vga')+1],'none');
    assert.ok(qxl.includes('qxl-vga,id=agentos-display,vgamem_mb=32,xres=1920,yres=1080'));
    assert.equal(qxl[qxl.indexOf('-display')+1],'none');
    const fallback=buildWindows11Args(config);assert.equal(fallback[fallback.indexOf('-vga')+1],'std');
    assert.throws(()=>buildWindows11Args({...config,graphics:'qxl,host-share=on'}));
  });
  await test('Windows11: authenticated workbench exposes reconnect without accepting viewer paths or secrets',async()=>{
    const fs=await import('node:fs'),os=await import('node:os'),path=await import('node:path');
    const {createRegistry}=await import('../server/registry.js');
    const {createUiServer}=await import('../server/ui-server.js');
    const registry=createRegistry({home:fs.mkdtempSync(path.join(os.tmpdir(),'agentos-desktop-api-'))});registry.init();
    const ui=createUiServer({registry,tools:{},catalogLoader:()=>({entries:[]}),windows11Service:{status:()=>({status:'idle'}),openDisplay:async input=>{assert.deepEqual(input,{id:'win11-owned'});return {viewer:'TigerVNC'};}}});
    const {port}=await ui.listen();const base=`http://127.0.0.1:${port}/api/windows11-desktop`;
    try{
      assert.equal((await fetch(base,{method:'POST',body:'{}'})).status,401);
      const reply=await fetch(`${base}?t=${ui.token}`,{method:'POST',body:JSON.stringify({id:'win11-owned'})});
      assert.equal(reply.status,200);assert.deepEqual(await reply.json(),{viewer:'TigerVNC'});
    }finally{await ui.close();}
  });
  await test('Windows11: failure to open a viewer preserves successful running status',async()=>{
    const fs=await import('node:fs'),os=await import('node:os'),path=await import('node:path');
    const {createWindows11Runtime}=await import('../server/windows11.js');
    const home=fs.mkdtempSync(path.join(os.tmpdir(),'agentos-display-fail-'));
    fs.writeFileSync(path.join(home,'windows11-host.json'),JSON.stringify({distro:'agentos-qemu-host-test',ownerToken:'a'.repeat(64)}));
    const actions=[];
    const runtime=createWindows11Runtime({registry:{home},whichImpl:s=>s,displayImpl:{check(){},async open(){throw Object.assign(Error('viewer could not start'),{code:'VIEWER_START_FAILED'});}},runImpl:async argv=>{
      actions.push(argv.at(-1));
      return {code:0,stdout:JSON.stringify({ok:true,result:argv.at(-1)==='start'?{status:'running',pid:42,accel:'kvm',display:'tigervnc'}:{port:5999,password:'abcdEF12'}})};
    }});
    const result=await runtime.start({id:'win11-owned',kind:'guided',diskFile:'D:\\owned\\disk.qcow2',storageDir:'D:\\owned',sshPort:23456,memMb:4096});
    assert.equal(result.status,'running');assert.equal(result.displayErrorCode,'VIEWER_START_FAILED');assert.deepEqual(actions,['start','console']);
  });
  await test('Windows11: default direct desktop is headless and GTK requires an explicit fallback', async () => {
    const {buildWindows11Args}=await import('../server/windows11.js');
    const vm={id:'win11-owned',diskFile:'/mnt/d/disk.qcow2',metaDir:'/mnt/d/standard',sshPort:23456};
    const direct=buildWindows11Args(vm);
    assert.equal(direct[direct.indexOf('-display')+1],'none');
    const fallback=buildWindows11Args({...vm,displayMode:'gtk'});
    assert.equal(fallback[fallback.indexOf('-display')+1],'gtk,gl=off,grab-on-hover=off');
    assert.throws(()=>buildWindows11Args({...vm,displayMode:'vnc=0.0.0.0:1'}));
  });
  await test('Windows11: desktop reconnect enforces Owner permission and never returns credentials', async () => {
    const fs=await import('node:fs'),os=await import('node:os'),path=await import('node:path');
    const {createRegistry}=await import('../server/registry.js');
    const {createWindows11HostService}=await import('../server/windows11.js');
    const registry=createRegistry({home:fs.mkdtempSync(path.join(os.tmpdir(),'agentos-display-'))});registry.init();
    fs.writeFileSync(path.join(registry.home,'windows11-host.json'),JSON.stringify({distro:'agentos-qemu-host-test',ownerToken:'a'.repeat(64)}));
    const env=await registry.create({backend:'qemu',kind:'guided',runtime:'wsl-standard',diskFile:'D:\\owned\\disk.qcow2',storageDir:'D:\\owned',memMb:4096});
    let allowed=false,opened=0;
    const displayImpl={check(){},async open(connection){assert.equal(connection.password,'abcdEF12');assert.equal(connection.port,5999);opened++;return {viewer:'TigerVNC',pid:123};}};
    const service=createWindows11HostService({registry,canManage:()=>allowed,displayImpl,whichImpl:s=>s,runImpl:async(argv)=>{
      assert.equal(argv.at(-1),'console');
      return {code:0,stdout:JSON.stringify({ok:true,result:{port:5999,password:'abcdEF12'}})};
    }});
    assert.equal(typeof service.openDisplay,'function');
    await assert.rejects(()=>service.openDisplay({id:env.id}),{code:'APPROVAL_REQUIRED'});assert.equal(opened,0);
    allowed=true;
    const result=await service.openDisplay({id:env.id});assert.equal(opened,1);assert.equal(result.viewer,'TigerVNC');assert.equal(JSON.stringify(result).includes('abcdEF12'),false);
    await assert.rejects(()=>service.openDisplay({id:env.id,port:1234}),{code:'INVALID_REQUEST'});
    await registry.update(env.id,{managedOwner:{scopeId:'core-owned'}});
    await assert.rejects(()=>service.openDisplay({id:env.id}),{code:'INVALID_ENV'});assert.equal(opened,1);
  });
  await test('Windows11: CPU allocation uses one socket and persists the configured core count', async () => {
    const {buildWindows11Args,createWindows11Runtime}=await import('../server/windows11.js');
    const fs=await import('node:fs'),os=await import('node:os'),path=await import('node:path');
    const config={id:'win11-owned',diskFile:'/mnt/d/disk.qcow2',metaDir:'/mnt/d/standard',sshPort:23456,memMb:4096,smp:4};
    const args=buildWindows11Args(config);
    assert.equal(args[args.indexOf('-smp')+1],'4,sockets=1,cores=4,threads=1');
    for(const smp of [0,1,3.5,17,'4,cores=99'])assert.throws(()=>buildWindows11Args({...config,smp}));
    const home=fs.mkdtempSync(path.join(os.tmpdir(),'agentos-cpu-'));
    fs.writeFileSync(path.join(home,'windows11-host.json'),JSON.stringify({distro:'agentos-qemu-host-test',ownerToken:'a'.repeat(64)}));
    let actual;
    const runtime=createWindows11Runtime({registry:{home},whichImpl:s=>s,runImpl:async(argv,opts)=>{actual=JSON.parse(opts.input).vm;return {code:0,stdout:JSON.stringify({ok:true,result:{pid:42,accel:'kvm'}})};}});
    await runtime.start({id:config.id,diskFile:'D:\\owned\\disk.qcow2',storageDir:'D:\\owned',sshPort:23456,memMb:4096,smp:4,graphics:'qxl'});
    assert.equal(actual.kvmArgv[actual.kvmArgv.indexOf('-smp')+1],'4,sockets=1,cores=4,threads=1');
    assert.ok(actual.kvmArgv.includes('qxl-vga,id=agentos-display,vgamem_mb=32,xres=1920,yres=1080'));
  });
  await test('Windows11: standard hardware includes Secure Boot firmware TPM2 SATA and absolute pointer', async () => {
    const { buildWindows11Args } = await import('../server/windows11.js');
    const args = buildWindows11Args({ id: 'win11-owned', diskFile: '/mnt/d/My VM/disk.qcow2', isoFile: '/mnt/f/Windows.iso', metaDir: '/mnt/d/My VM/standard', sshPort: 23456, memMb: 4096 });
    assert.ok(args.includes('q35,smm=on')); assert.ok(args.includes('max'));
    assert.ok(args.some((s) => s.includes('OVMF_CODE_4M.secboot.fd')));
    assert.ok(args.includes('driver=cfi.pflash01,property=secure,value=on'));
    assert.ok(args.includes('emulator,id=tpm0,chardev=chrtpm'));
    assert.ok(args.includes('tpm-tis,tpmdev=tpm0'));
    assert.ok(args.includes('usb-tablet,bus=agentos-usb.0'));
    assert.ok(args.includes('ide-hd,drive=osdisk,bus=ide.0,bootindex=1'));
    assert.ok(args.includes('ide-cd,drive=installiso,bus=ide.1,bootindex=2'));
    assert.match(args.join(' '), /restrict=on.*127\.0\.0\.1:23456/);
    assert.equal(args.includes('-virtfs'), false);
  });
  await test('Windows11: ejected installer remains detached on every subsequent start', async () => {
    const { buildWindows11Args } = await import('../server/windows11.js');
    const args = buildWindows11Args({ id: 'win11-owned', diskFile: '/mnt/d/disk.qcow2', isoFile: '/mnt/f/Windows.iso', installationMediaAttached: false, metaDir: '/mnt/d/standard', sshPort: 23456 });
    assert.equal(args.some(arg => arg.includes('Windows.iso') || arg.includes('installiso')), false);
    assert.ok(args.some(arg => arg.includes('drive=osdisk')));
  });
  await test('ISO lifecycle: explicit eject preserves disk and ISO and persists across engine recreation', async () => {
    const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
    const { createRegistry } = await import('../server/registry.js');
    const { createTools } = await import('../server/tools.js');
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agentos-eject-'));
    const registry = createRegistry({home}); registry.init();
    const iso = path.join(home,'keep.iso'), disk = path.join(home,'keep.qcow2');
    fs.writeFileSync(iso,'original ISO'); fs.writeFileSync(disk,'installed system');
    const env = await registry.create({backend:'qemu',kind:'guided',image:'other-windows',diskFile:disk,isoFile:iso,serialLog:path.join(home,'serial.log'),pidFile:path.join(home,'vm.pid'),sshPort:23456,status:'stopped'});
    const tools = createTools({registry,catalog:{entries:[]},detectImpl:async()=>({}),whichImpl:s=>s,spawnDetached(){throw Error('eject must not spawn a VM');}});
    const denied = await tools.call('agentos_env_eject_iso',{id:env.id});
    assert.equal(denied.isError,true); assert.equal(registry.get(env.id).installationMediaAttached,undefined);
    const result = await tools.call('agentos_env_eject_iso',{id:env.id,confirm:true});
    assert.equal(result.isError,undefined);
    const reloaded = createRegistry({home}).get(env.id);
    assert.equal(reloaded.installationMediaAttached,false);
    assert.equal(fs.readFileSync(iso,'utf8'),'original ISO'); assert.equal(fs.readFileSync(disk,'utf8'),'installed system');
    const {buildQemuArgs} = await import('../server/backends/qemu.js');
    assert.equal(buildQemuArgs({env:reloaded,qemuBin:'qemu',accel:'tcg'}).some(arg=>arg.includes('keep.iso')),false);
  });
  await test('Windows11: only explicit per-VM internet mode enables NAT outbound and SSH stays loopback', async () => {
    const {buildWindows11Args} = await import('../server/windows11.js');
    const config={id:'win11-owned',diskFile:'/mnt/d/disk.qcow2',metaDir:'/mnt/d/standard',sshPort:23456};
    const isolated=buildWindows11Args(config), connected=buildWindows11Args({...config,networkMode:'internet'});
    assert.ok(isolated.includes('user,id=agentos-net0,restrict=on,ipv6=off,model=e1000e,hostfwd=tcp:127.0.0.1:23456-:22'));
    assert.ok(connected.includes('user,id=agentos-net0,restrict=off,ipv6=off,model=e1000e,hostfwd=tcp:127.0.0.1:23456-:22'));
    assert.throws(()=>buildWindows11Args({...config,networkMode:'internet,hostfwd=tcp::80-:80'}));
    assert.equal(connected.some(arg=>/bridge|tap|smb=|virtfs/.test(arg)),false);
  });
  await test('Windows11: host conversion handles Unicode and rejects UNC or relative paths', async () => {
    const { windowsPathToWsl } = await import('../server/windows11.js');
    assert.equal(windowsPathToWsl('D:\\虚拟电脑\\My Systems'), '/mnt/d/虚拟电脑/My Systems');
    for (const value of ['relative', '\\\\server\\share', 'C:relative']) assert.throws(() => windowsPathToWsl(value));
  });
  await test('Windows11: Owner network changes persist only for stopped standalone VMs', async () => {
    const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
    const {createRegistry} = await import('../server/registry.js');
    const {createWindows11HostService,createWindows11Runtime} = await import('../server/windows11.js');
    const home=fs.mkdtempSync(path.join(os.tmpdir(),'agentos-network-')),registry=createRegistry({home});registry.init();
    fs.writeFileSync(path.join(home,'windows11-host.json'),JSON.stringify({distro:'agentos-qemu-host-test',ownerToken:'a'.repeat(64)}));
    const env=await registry.create({backend:'qemu',kind:'guided',runtime:'wsl-standard',diskFile:'D:\\owned\\disk.qcow2',storageDir:'D:\\owned',memMb:6144});
    let allowed=false,running=false,calls=0,lastArgs;
    const runImpl=async(argv,options)=>{calls++;lastArgs=JSON.parse(options.input).vm?.argv;return {code:0,stdout:JSON.stringify({ok:true,result:argv.at(-1)==='status'?{running}:{pid:123,accel:'kvm'}})};};
    const service=createWindows11HostService({registry,canManage:()=>allowed,runImpl,whichImpl:s=>s});
    await assert.rejects(()=>service.setNetwork({id:env.id,mode:'internet',confirm:true}),{code:'APPROVAL_REQUIRED'});assert.equal(calls,0);
    allowed=true;running=true;
    await assert.rejects(()=>service.setNetwork({id:env.id,mode:'internet',confirm:true}),{code:'ENV_RUNNING'});assert.equal(registry.get(env.id).networkMode,undefined);
    running=false;await service.setNetwork({id:env.id,mode:'internet',confirm:true});
    assert.equal(createRegistry({home}).get(env.id).networkMode,'internet');
    await registry.update(env.id,{sshPort:23456}); // start allocates the port; status and settings must not require one.
    await createWindows11Runtime({registry,runImpl,whichImpl:s=>s}).start(registry.get(env.id));
    assert.ok(lastArgs.includes('user,id=agentos-net0,restrict=off,ipv6=off,model=e1000e,hostfwd=tcp:127.0.0.1:23456-:22'));
    await registry.update(env.id,{managedOwner:{scopeId:'core-owned'}});const before=calls;
    await assert.rejects(()=>service.setNetwork({id:env.id,mode:'isolated',confirm:true}),{code:'INVALID_ENV'});assert.equal(calls,before);
  });
  await test('Windows11: missing dedicated host fails before any WSL command or side effect', async () => {
    const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
    const { createWindows11Runtime } = await import('../server/windows11.js'); let calls = 0;
    const runtime = createWindows11Runtime({ registry: { home: fs.mkdtempSync(path.join(os.tmpdir(), 'agentos-no-win11-host-')) }, runImpl: async () => { calls++; } });
    await assert.rejects(() => runtime.start({ id: 'win11-owned' }), (e) => e.code === 'WINDOWS11_HOST_REQUIRED');
    assert.equal(calls, 0);
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  let failures = 0;
  await runWindows11Tests(async (name, fn) => { try { await fn(); console.log('PASS', name); } catch (error) { failures++; console.error('FAIL', name, error); } });
  process.exitCode = failures ? 1 : 0;
}
