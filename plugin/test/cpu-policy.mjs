import assert from 'node:assert/strict';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {detectCpuPolicy, validateCpuChoice, applyOwnedCpuPolicy} from '../server/cpu-policy.js';

// Deliberately distinct IDs, physical cores and efficiency values catch reversed
// performance/efficiency mapping and accidental use of logical indices as IDs.
const cpuSets = [
  {id:100,group:0,logicalProcessorIndex:0,coreIndex:0,efficiencyClass:8,parked:false,allocated:false,allocatedToTargetProcess:false},
  {id:101,group:0,logicalProcessorIndex:1,coreIndex:0,efficiencyClass:8,parked:false,allocated:false,allocatedToTargetProcess:false},
  {id:104,group:0,logicalProcessorIndex:2,coreIndex:1,efficiencyClass:8,parked:false,allocated:false,allocatedToTargetProcess:false},
  {id:110,group:0,logicalProcessorIndex:3,coreIndex:2,efficiencyClass:0,parked:false,allocated:false,allocatedToTargetProcess:false},
  {id:111,group:1,logicalProcessorIndex:0,coreIndex:0,efficiencyClass:0,parked:true,allocated:false,allocatedToTargetProcess:false},
  {id:112,group:1,logicalProcessorIndex:1,coreIndex:1,efficiencyClass:0,parked:false,allocated:true,allocatedToTargetProcess:false},
];
const response = (value) => ({code:0,stdout:JSON.stringify(value),stderr:''});
const fixtureTopology = () => detectCpuPolicy({platform:'win32',runImpl:async()=>response({cpuSets})});
const native = {backend:'qemu',runtime:'native',cpus:2};
const env = {id:'test-pc',backend:'qemu',runtime:'native',qemuBinary:'C:\\Program Files\\qemu\\qemu-system-x86_64w.exe'};

export async function runCpuPolicyTests(test) {
  await test('CPU policy: other platforms report unsupported without launching PowerShell',async()=>{
    const topology=await detectCpuPolicy({platform:'linux',runImpl:()=>{throw Error('must not run');}});
    assert.equal(topology.supported,false);assert.equal(topology.hybrid,false);assert.deepEqual(topology.classes,[]);
    assert.match(topology.reason,/Windows/);
  });
  await test('CPU policy: Windows classes preserve CPU Set IDs, groups and SMT core counts',async()=>{
    const topology=await fixtureTopology();
    assert.equal(topology.supported,true);assert.equal(topology.hybrid,true);
    assert.equal(topology.logicalProcessors,6);assert.equal(topology.physicalCores,5);
    assert.deepEqual(topology.classes.map(c=>({value:c.efficiencyClass,logical:c.logicalProcessors,available:c.availableLogicalProcessors,cores:c.physicalCores})),[
      {value:0,logical:3,available:2,cores:3},{value:8,logical:3,available:3,cores:2}
    ]);
  });
  await test('CPU policy: packaged workbench resolves Windows PowerShell without relying on PATH',async()=>{
    const topology=await detectCpuPolicy({platform:'win32',runImpl:async(argv)=>{
      assert.equal(path.win32.isAbsolute(argv[0]),true);
      assert.equal(path.win32.basename(argv[0]).toLowerCase(),'powershell.exe');
      assert.match(argv[0],/System32[\\/]WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$/i);
      return response({cpuSets});
    }});
    assert.equal(topology.supported,true);
  });
  await test('CPU policy: unsupported or malformed probes never invent core classes',async()=>{
    for(const probe of [{code:1,stdout:'',stderr:'not available'},response({cpuSets:[]}),response({cpuSets:[cpuSets[0],cpuSets[0]]}),response({cpuSets:[{...cpuSets[0],efficiencyClass:256}]}),response({cpuSets:[{...cpuSets[0],id:'100'}]}),{code:0,stdout:'not JSON',stderr:''}]){
      const topology=await detectCpuPolicy({platform:'win32',runImpl:async()=>probe});
      assert.equal(topology.supported,false);assert.equal(topology.hybrid,false);assert.deepEqual(topology.classes,[]);
    }
    const unavailable=await detectCpuPolicy({platform:'win32',runImpl:async()=>{throw Error('denied');}});
    assert.equal(unavailable.supported,false);
  });
  await test('CPU policy: automatic mode validates integer CPU limits without requiring topology',()=>{
    assert.equal(validateCpuChoice({...native,cpus:32}).cpus,32);
    assert.equal(validateCpuChoice({backend:'qemu',runtime:'wsl-standard',cpus:2}).preference,'auto');
    assert.equal(validateCpuChoice({backend:'qemu',runtime:'wsl-standard',cpus:16}).cpus,16);
    for(const cpus of [0,33,1.5,'2',null,NaN,Infinity])assert.throws(()=>validateCpuChoice({...native,cpus}),{code:'INVALID_CPU_COUNT'});
    for(const cpus of [1,17])assert.throws(()=>validateCpuChoice({backend:'qemu',runtime:'wsl-standard',cpus}),{code:'INVALID_CPU_COUNT'});
    assert.throws(()=>validateCpuChoice({...native,preference:'big'}),{code:'INVALID_CPU_PREFERENCE'});
  });
  await test('CPU policy: WSL and shared backends reject physical core preferences even with hybrid host evidence',async()=>{
    const topology=await fixtureTopology();
    for(const choice of [{backend:'qemu',runtime:'wsl-standard'},{backend:'wsl',runtime:'native'},{backend:'docker',runtime:'native'},{backend:'android',runtime:'native'}]){
      assert.throws(()=>validateCpuChoice({...choice,cpus:2,preference:'performance',topology}),{code:'CPU_POLICY_UNSUPPORTED'});
    }
  });
  await test('CPU policy: uniform CPUs do not acquire invented performance and efficiency classes',async()=>{
    const topology=await detectCpuPolicy({platform:'win32',runImpl:async()=>response({cpuSets:cpuSets.slice(0,3)})});
    assert.equal(topology.hybrid,false);
    assert.throws(()=>validateCpuChoice({...native,preference:'efficiency',topology}),{code:'CPU_POLICY_UNSUPPORTED'});
  });
  await test('CPU policy: performance uses highest class, efficiency uses lowest, reserved sets excluded',async()=>{
    const topology=await fixtureTopology();
    const fast=validateCpuChoice({...native,preference:'performance',topology});
    assert.equal(fast.efficiencyClass,8);assert.deepEqual(fast.cpuSetIds,[100,101,104]);assert.equal(fast.method,'windows-cpu-sets');
    assert.equal(fast.scope,'process-default');assert.equal(fast.exclusive,false);
    const efficient=validateCpuChoice({...native,preference:'efficiency',topology});
    assert.equal(efficient.efficiencyClass,0);assert.deepEqual(efficient.cpuSetIds,[110,111]);
    assert.throws(()=>validateCpuChoice({...native,cpus:3,preference:'efficiency',topology}),{code:'CPU_COUNT_EXCEEDS_CLASS'});
  });
  await test('CPU policy: client summaries cannot override the underlying topology',async()=>{
    const topology=await fixtureTopology();
    assert.throws(()=>validateCpuChoice({...native,preference:'performance',topology:{...topology,cpuSets:[],hybrid:true}}),{code:'CPU_POLICY_UNSUPPORTED'});
    const selected=validateCpuChoice({...native,preference:'performance',topology:{...topology,classes:[{efficiencyClass:99,cpuSetIds:[999]}]},cpuSetIds:[999]});
    assert.deepEqual(selected.cpuSetIds,[100,101,104]);
  });
  await test('CPU policy: automatic application makes no process changes',async()=>{
    const result=await applyOwnedCpuPolicy(env,123,validateCpuChoice(native),{platform:'win32',runImpl:()=>{throw Error('must not run');}});
    assert.equal(result.applied,false);assert.equal(result.preference,'auto');
  });
  await test('CPU policy: native application passes exact executable, PID, name and CPU set IDs',async()=>{
    const selected=validateCpuChoice({...native,preference:'performance',topology:await fixtureTopology()});
    const result=await applyOwnedCpuPolicy(env,123,selected,{platform:'win32',runImpl:async(argv,options)=>{
      const arg=(key)=>argv[argv.indexOf(key)+1];
      assert.equal(arg('-Action'),'apply');assert.equal(arg('-TargetPid'),'123');assert.equal(arg('-ExpectedName'),'agentos-test-pc');
      assert.equal(arg('-ExpectedExecutable'),env.qemuBinary);assert.equal(arg('-CpuSetIds'),'100,101,104');assert.equal(arg('-ExpectedEfficiencyClass'),'8');
      assert.ok(options.timeoutMs>0);assert.equal(argv.includes('-Command'),false);
      return response({applied:true,pid:123,cpuSetIds:[104,100,101]});
    }});
    assert.equal(result.applied,true);assert.deepEqual(result.cpuSetIds,[100,101,104]);assert.equal(result.exclusive,false);
  });
  await test('CPU policy: unsafe target identities are refused before any host command',async()=>{
    const selected=validateCpuChoice({...native,preference:'performance',topology:await fixtureTopology()});
    const runImpl=()=>{throw Error('must not run');};
    for(const changed of [{...env,id:'test" -name other'},{...env,qemuBinary:'qemu-system-x86_64.exe'},{...env,qemuBinary:'C:\\Windows\\System32\\vmmem.exe'},{...env,backend:'wsl'},{...env,runtime:'wsl-standard'}]){
      await assert.rejects(()=>applyOwnedCpuPolicy(changed,123,selected,{platform:'win32',runImpl}),e=>['CPU_POLICY_UNSUPPORTED','CPU_POLICY_TARGET_INVALID'].includes(e.code));
    }
    for(const pid of [0,-1,1.5,'123'])await assert.rejects(()=>applyOwnedCpuPolicy(env,pid,selected,{platform:'win32',runImpl}),{code:'CPU_POLICY_TARGET_INVALID'});
    await assert.rejects(()=>applyOwnedCpuPolicy(env,123,{...selected,cpuSetIds:[100,'101']},{platform:'win32',runImpl}),{code:'CPU_POLICY_TARGET_INVALID'});
  });
  await test('CPU policy: application requires exact readback and rejects process or topology changes',async()=>{
    const selected=validateCpuChoice({...native,preference:'performance',topology:await fixtureTopology()});
    for(const result of [{code:1,stdout:'',stderr:'CPU_POLICY_TARGET_MISMATCH'},response({applied:true,pid:124,cpuSetIds:selected.cpuSetIds}),response({applied:true,pid:123,cpuSetIds:[100,101]}),response({applied:false,pid:123,cpuSetIds:selected.cpuSetIds})]){
      await assert.rejects(()=>applyOwnedCpuPolicy(env,123,selected,{platform:'win32',runImpl:async()=>result}),{code:'CPU_POLICY_APPLY_FAILED'});
    }
  });
}

if(import.meta.url===pathToFileURL(process.argv[1]||'').href){
  let passed=0,failed=0;
  await runCpuPolicyTests(async(name,fn)=>{try{await fn();passed++;console.log('PASS',name);}catch(error){failed++;console.error('FAIL',name,error);}});
  console.log(`${passed} passed, ${failed} failed`);process.exitCode=failed?1:0;
}
