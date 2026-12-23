import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRegistry } from '../server/registry.js';
import { run, which } from '../server/util.js';

const monitorUrl = new URL('../server/runtime-monitor.js', import.meta.url);
const module = fs.existsSync(monitorUrl) ? await import(monitorUrl) : {};

async function fixture(options = {}) {
  assert.equal(typeof module.createRuntimeMonitor, 'function', 'runtime monitor factory must be implemented');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agentos-metrics-test-'));
  const registry = createRegistry({ home });
  registry.init();
  const env = await registry.create({ id: 'metrics-owned', backend: 'qemu', runtime: 'wsl-standard', kind: 'guided', status: 'running', diskFile: 'D:\\owned\\system.qcow2', storageDir: 'D:\\owned', memMb: 6144, smp: 4, ...options.env });
  fs.writeFileSync(path.join(home, 'windows11-host.json'), JSON.stringify({ distro: 'agentos-qemu-host-test', ownerToken: 'a'.repeat(64) }));
  let time = 1000;
  const calls = [];
  const points = [...(options.points || [])];
  const monitor = module.createRuntimeMonitor({ registry, platform: 'win32', whichImpl: () => 'wsl.exe', clock: () => time, runImpl: async (argv, opts = {}) => {
    calls.push({ argv, opts });
    if (argv.includes('--list')) return { code: 0, stdout: options.runningList ?? 'agentos-qemu-host-test\r\n', stderr: '' };
    if (options.sampleImpl) return options.sampleImpl(argv, opts);
    return { code: 0, stdout: JSON.stringify({ ok: true, result: points.shift() }), stderr: '' };
  }, ...options.monitor });
  return { home, registry, env, monitor, calls, advance(ms = 1000) { time += ms; }, close() { fs.rmSync(home, { recursive: true, force: true }); } };
}

function point(overrides = {}) {
  return { state: 'running', processKey: 'b'.repeat(64), cpuTimeMs: 2000, monotonicMs: 10000, hostResidentBytes: 512 * 1024 * 1024, allocatedCpus: 4, configuredMb: 6144, ...overrides };
}

export async function runRuntimeMonitorTests(test) {
  await test('Runtime metrics: first point is unavailable then CPU uses elapsed process time per allocated vCPU', async () => {
    const f = await fixture({ points: [point(), point({ cpuTimeMs: 4000, monotonicMs: 11000 })] });
    try {
      const first = await f.monitor.sample({ id: f.env.id });
      assert.equal(first.state, 'running');
      assert.deepEqual(first.cpu, { percent: null, allocatedCpus: 4, sampleMs: null });
      assert.deepEqual(first.memory, { configuredMb: 6144, hostResidentMb: 512, guestUsedMb: null });
      assert.ok(first.limitations.some(value => value.startsWith('CPU_WARMUP:')));
      f.advance();
      const second = await f.monitor.sample({ id: f.env.id });
      assert.equal(second.cpu.percent, 50);
      assert.equal(second.cpu.sampleMs, 1000);
      assert.ok(Number.isFinite(Date.parse(second.sampledAt)));
      assert.equal(JSON.stringify(second).includes('processKey'), false);
      assert.equal(JSON.stringify(second).includes('ownerToken'), false);
      assert.equal(JSON.stringify(second).includes('owned\\'), false);
    } finally { f.close(); }
  });
  await test('Runtime metrics: polling never wakes a stopped WSL distro or calls its helper', async () => {
    const f = await fixture({ runningList: 'another-user-distro\r\n' });
    try {
      const sample = await f.monitor.sample({ id: f.env.id });
      assert.equal(sample.state, 'stopped');
      assert.equal(sample.cpu.percent, null);
      assert.equal(sample.memory.hostResidentMb, null);
      assert.equal(sample.memory.configuredMb, 6144);
      assert.equal(f.calls.length, 1);
      assert.deepEqual(f.calls[0].argv.slice(1), ['--list', '--running', '--quiet']);
      assert.ok(sample.limitations.some(value => value.startsWith('HOST_STOPPED:')));
    } finally { f.close(); }
  });
  await test('Runtime metrics: unsupported backends cannot report aggregate vmmem or stale registry running status', async () => {
    for (const env of [{ backend: 'wsl' }, { backend: 'docker' }, { backend: 'qemu', runtime: 'unknown-runtime' }]) {
      const f = await fixture({ env });
      try {
        const sample = await f.monitor.sample({ id: f.env.id });
        assert.equal(sample.state, 'unknown');
        assert.equal(sample.cpu.percent, null);
        assert.equal(sample.memory.hostResidentMb, null);
        assert.equal(sample.memory.guestUsedMb, null);
        assert.equal(f.calls.length, 0);
        assert.ok(sample.limitations.some(value => value.startsWith('BACKEND_UNSUPPORTED:')));
      } finally { f.close(); }
    }
  });
  await test('Runtime metrics: fixed helper receives only matching private VM identity via stdin', async () => {
    const f = await fixture({ points: [point()], runningList: '\uFEFFa\0g\0e\0n\0t\0o\0s\0-\0q\0e\0m\0u\0-\0h\0o\0s\0t\0-\0t\0e\0s\0t\0\r\0\n\0' });
    try {
      assert.equal((await f.monitor.sample({ id: f.env.id })).state, 'running');
      const call = f.calls.find(value => value.argv.includes('--exec'));
      assert.deepEqual(call.argv.slice(1, 8), ['-d', 'agentos-qemu-host-test', '--user', 'root', '--exec', 'python3', '-B']);
      assert.ok(call.argv.at(-1).endsWith('/server/runtime-metrics.py'));
      assert.equal(call.argv.join(' ').includes('a'.repeat(64)), false);
      const request = JSON.parse(call.opts.input);
      assert.equal(request.ownerToken, 'a'.repeat(64));
      assert.equal(request.vm.id, f.env.id);
      assert.equal(request.vm.diskFile, '/mnt/d/owned/system.qcow2');
      assert.equal(request.vm.metaDir, '/mnt/d/owned/windows11-standard');
      assert.equal('argv' in request.vm, false);
      assert.equal('action' in request, false);
    } finally { f.close(); }
  });
  await test('Runtime metrics: concurrent polls coalesce and short repeated polls use a monotonic cache', async () => {
    let release;
    const waiting = new Promise(resolve => { release = resolve; });
    const f = await fixture({ sampleImpl: async () => { await waiting; return { code: 0, stdout: JSON.stringify({ ok: true, result: point() }) }; } });
    try {
      const one = f.monitor.sample({ id: f.env.id });
      const two = f.monitor.sample({ id: f.env.id });
      release();
      const [first, second] = await Promise.all([one, two]);
      assert.deepEqual(first, second);
      assert.equal(f.calls.filter(value => value.argv.includes('--exec')).length, 1);
      f.advance(100);
      await f.monitor.sample({ id: f.env.id });
      assert.equal(f.calls.filter(value => value.argv.includes('--exec')).length, 1);
      f.advance(1000);
      await f.monitor.sample({ id: f.env.id });
      assert.equal(f.calls.filter(value => value.argv.includes('--exec')).length, 2);
    } finally { f.close(); }
  });
  await test('Runtime metrics: restarted processes, reset counters and non-increasing sample clocks never become zero CPU', async () => {
    for (const next of [point({ processKey: 'c'.repeat(64), monotonicMs: 11000 }), point({ cpuTimeMs: 1000, monotonicMs: 11000 }), point({ cpuTimeMs: 3000, monotonicMs: 10000 }), point({ cpuTimeMs: 3000, monotonicMs: 9000 })]) {
      const f = await fixture({ points: [point(), next] });
      try {
        await f.monitor.sample({ id: f.env.id }); f.advance();
        const sample = await f.monitor.sample({ id: f.env.id });
        assert.equal(sample.state, 'running');
        assert.equal(sample.cpu.percent, null);
        assert.equal(sample.cpu.sampleMs, null);
        assert.ok(sample.limitations.some(value => value.startsWith('CPU_SAMPLE_RESET:')));
      } finally { f.close(); }
    }
  });
  await test('Runtime metrics: measured idle is zero and process overhead is not clamped to 100 percent', async () => {
    const f = await fixture({ points: [point(), point({ monotonicMs: 11000 }), point({ cpuTimeMs: 7000, monotonicMs: 12000 })] });
    try {
      await f.monitor.sample({ id: f.env.id }); f.advance();
      assert.equal((await f.monitor.sample({ id: f.env.id })).cpu.percent, 0);
      f.advance();
      assert.equal((await f.monitor.sample({ id: f.env.id })).cpu.percent, 125);
    } finally { f.close(); }
  });
  await test('Runtime metrics: stopped or unavailable observations discard the old CPU baseline and memory', async () => {
    for (const unavailable of [{ ok: true, result: { state: 'stopped', reason: 'PROCESS_EXITED' } }, { ok: false, code: 'RUNTIME_OWNERSHIP_MISMATCH', error: 'private host path / secret owner token' }, { ok: true, result: point({ hostResidentBytes: -1 }) }]) {
      let calls = 0;
      const responses = [{ ok: true, result: point() }, unavailable, { ok: true, result: point({ cpuTimeMs: 6000, monotonicMs: 14000 }) }];
      const f = await fixture({ sampleImpl: async () => ({ code: 0, stdout: JSON.stringify(responses[calls++]) }) });
      try {
        await f.monitor.sample({ id: f.env.id }); f.advance();
        const sample = await f.monitor.sample({ id: f.env.id });
        assert.equal(sample.state, unavailable.result?.state === 'stopped' ? 'stopped' : 'unknown');
        assert.equal(sample.cpu.percent, null);
        assert.equal(sample.memory.hostResidentMb, null);
        assert.equal(JSON.stringify(sample).includes('private host path'), false);
        f.advance();
        assert.equal((await f.monitor.sample({ id: f.env.id })).cpu.percent, null);
      } finally { f.close(); }
    }
  });
  await test('Runtime metrics: WSL enumeration failure is unknown and never starts a host', async () => {
    const f = await fixture({ monitor: { runImpl: async argv => { assert.ok(argv.includes('--list')); return { code: 1, stdout: 'private-host-details' }; } } });
    try {
      const sample = await f.monitor.sample({ id: f.env.id });
      assert.equal(sample.state, 'unknown');
      assert.equal(sample.memory.hostResidentMb, null);
      assert.ok(sample.limitations.some(value => value.startsWith('HOST_STATUS_UNAVAILABLE:')));
      assert.equal(JSON.stringify(sample).includes('private-host-details'), false);
    } finally { f.close(); }
  });
  await test('Runtime metrics: request paths and commands are rejected before any host execution', async () => {
    const f = await fixture();
    try {
      for (const input of [null, {}, { id: '../escape' }, { id: f.env.id, command: 'anything' }, { id: f.env.id, distro: 'other' }]) {
        await assert.rejects(() => f.monitor.sample(input), { code: 'INVALID_REQUEST' });
      }
      assert.equal(f.calls.length, 0);
      await assert.rejects(() => f.monitor.sample({ id: 'nonexistent-owned' }), { code: 'ENV_NOT_FOUND' });
    } finally { f.close(); }
  });
  await test('Runtime metrics: missing or corrupt binding and invalid helper results fail closed without private errors', async () => {
    const f = await fixture({ points: [point()] });
    try {
      fs.writeFileSync(path.join(f.home, 'windows11-host.json'), 'not json and private detail');
      const sample = await f.monitor.sample({ id: f.env.id });
      assert.equal(sample.state, 'unknown');
      assert.equal(sample.cpu.percent, null);
      assert.equal(f.calls.length, 0);
      assert.equal(JSON.stringify(sample).includes(f.home), false);
      assert.ok(sample.limitations.some(value => value.startsWith('HOST_BINDING_UNAVAILABLE:')));
    } finally { f.close(); }
  });
  await test('Runtime metrics: paused, sleeping and unreachable QMP states preserve verified process RAM', async () => {
    for (const guestState of ['running', 'paused', 'suspended', null]) {
      const f = await fixture({ points: [point({ guestState })] });
      try {
        const sample = await f.monitor.sample({ id: f.env.id });
        assert.equal(sample.state, 'running');
        assert.equal(sample.guestState, guestState);
        assert.equal(sample.memory.hostResidentMb, 512);
        if (guestState === null) assert.ok(sample.limitations.some(value => value.startsWith('GUEST_STATE_UNAVAILABLE:')));
      } finally { f.close(); }
    }
  });
  await test('Runtime metrics native Windows: fixed PowerShell helper supplies owned CPU delta and process working set', async () => {
    const f = await fixture({ env: { runtime: 'native', pid: 4242 }, points: [point(), point({ cpuTimeMs: 4000, monotonicMs: 11000 })], monitor: { whichImpl: name => name } });
    try {
      const first = await f.monitor.sample({ id: f.env.id });
      assert.equal(first.state, 'running');
      assert.equal(first.guestState, null);
      assert.equal(first.memory.hostResidentMb, 512);
      assert.equal(first.cpu.percent, null);
      assert.equal(f.calls[0].argv[0], 'powershell.exe');
      assert.ok(f.calls[0].argv.includes('-File'));
      assert.equal(f.calls[0].argv.includes('-Command'), false);
      assert.ok(f.calls[0].argv.at(-1).endsWith('runtime-metrics.ps1'));
      assert.deepEqual(JSON.parse(f.calls[0].opts.input), { id: f.env.id, pid: 4242 });
      assert.equal(f.calls.some(call => call.argv.includes('--list')), false);
      f.advance();
      assert.equal((await f.monitor.sample({ id: f.env.id })).cpu.percent, 50);
    } finally { f.close(); }
  });
  await test('Runtime metrics native Windows: untagged old processes and missing PID remain identity unavailable', async () => {
    for (const pid of [undefined, 4242]) {
      const f = await fixture({ env: { runtime: undefined, pid }, sampleImpl: async () => ({ code: 1, stdout: JSON.stringify({ ok: false, code: 'RUNTIME_IDENTITY_UNAVAILABLE' }) }) });
      try {
        const sample = await f.monitor.sample({ id: f.env.id });
        assert.equal(sample.state, 'unknown');
        assert.equal(sample.memory.hostResidentMb, null);
        assert.ok(sample.limitations.some(value => value.startsWith('RUNTIME_IDENTITY_UNAVAILABLE:')));
        if (pid === undefined) assert.equal(f.calls.length, 0);
      } finally { f.close(); }
    }
  });
  await test('Runtime metrics native Windows: a changed registry PID invalidates the short cache and CPU baseline', async () => {
    const f = await fixture({ env: { runtime: 'native', pid: 4242 }, points: [point(), point({ processKey: 'd'.repeat(64), hostResidentBytes: 256 * 1024 * 1024 })] });
    try {
      await f.monitor.sample({ id: f.env.id });
      await f.registry.update(f.env.id, { pid: 4343 });
      const sample = await f.monitor.sample({ id: f.env.id });
      assert.equal(sample.state, 'running');
      assert.equal(sample.cpu.percent, null);
      assert.equal(sample.memory.hostResidentMb, 256);
      assert.equal(f.calls.length, 2);
      assert.equal(JSON.parse(f.calls[1].opts.input).pid, 4343);
    } finally { f.close(); }
  });
}

const pythonFixtures = String.raw`
import hashlib, importlib.util, json, sys, tempfile, unittest
from pathlib import Path
from unittest.mock import patch
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('agentos_runtime_metrics_test', sys.argv[1])
metrics = importlib.util.module_from_spec(spec)
spec.loader.exec_module(metrics)

class RuntimeMetricsTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='agentos-runtime-metrics-fixture-')
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.proc = self.root / 'proc'
        self.host = self.root / 'host'
        self.meta = self.root / 'vm' / 'windows11-standard'
        self.host.mkdir(); self.meta.mkdir(parents=True)
        (self.proc / '4242').mkdir(parents=True)
        (self.proc / 'sys/kernel/random').mkdir(parents=True)
        (self.proc / 'sys/kernel/random/boot_id').write_text('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee')
        self.token = 'a' * 64
        self.vm = {'id': 'metrics-owned', 'diskFile': '/mnt/d/owned/system.qcow2', 'metaDir': str(self.meta), 'memMb': 6144, 'smp': 4, 'uuid': None}
        (self.host / 'owner.json').write_text(json.dumps({'token': self.token}))
        (self.meta / '.agentos-standard.json').write_text(json.dumps({'id': self.vm['id'], 'owner': hashlib.sha256(self.token.encode()).hexdigest()}))
        (self.meta / 'state.json').write_text(json.dumps({'qemu': {'pid': 4242, 'start': '1000'}}))
        self.stat = '4242 (qemu (owned guest)) S 1 1 1 0 -1 0 0 0 0 0 120 30 0 0 20 0 6 0 1000 123456789 131072 0 0 0'
        (self.proc / '4242/stat').write_text(self.stat)
        (self.proc / '4242/cmdline').write_bytes(b'\0'.join([b'/usr/bin/qemu-system-x86_64', b'-name', b'AgentOS-Windows11-metrics-owned', b'-m', b'6144', b'-smp', b'4,sockets=1,cores=4,threads=1']) + b'\0')
        self.runner = metrics.load_runner()
        self.addCleanup(patch.stopall)
        patch.object(metrics, 'PROC_ROOT', self.proc).start()
        patch.object(self.runner, 'HOST_ROOT', self.host).start()
        patch.object(self.runner, 'RUNTIME_ROOT', self.root / 'runtime').start()
        patch.object(metrics.os, 'sysconf', side_effect=lambda name: {'SC_CLK_TCK': 100, 'SC_PAGE_SIZE': 4096}[name]).start()
        patch.object(metrics.time, 'monotonic_ns', return_value=10_000_000_000).start()

    def sample(self):
        return metrics.sample({'ownerToken': self.token, 'vm': self.vm})

    def snapshot(self):
        return {str(p.relative_to(self.root)): p.read_bytes() for p in self.root.rglob('*') if p.is_file()}

    def test_owned_process_cpu_rss_and_actual_vcpu_allocation_are_read_without_any_writes(self):
        before = self.snapshot()
        result = self.sample()
        self.assertEqual(result['state'], 'running')
        self.assertEqual(result['cpuTimeMs'], 1500)
        self.assertEqual(result['hostResidentBytes'], 536870912)
        self.assertEqual(result['allocatedCpus'], 4)
        self.assertEqual(result['configuredMb'], 6144)
        self.assertEqual(result['monotonicMs'], 10000)
        self.assertRegex(result['processKey'], r'^[a-f0-9]{64}$')
        self.assertNotIn('4242', json.dumps(result))
        self.assertEqual(self.snapshot(), before)

    def test_proc_parser_handles_spaces_and_parentheses_in_command_name(self):
        result = metrics.parse_proc_stat(self.stat)
        self.assertEqual(result, {'pid': 4242, 'state': 'S', 'start': '1000', 'cpuTicks': 150, 'rssPages': 131072})
        for invalid in ['garbage', '4242 (qemu) R 1 2', self.stat.replace('120 30', '-1 30')]:
            with self.assertRaises(ValueError): metrics.parse_proc_stat(invalid)

    def test_pid_reuse_does_not_sample_the_other_live_process(self):
        (self.proc / '4242/stat').write_text(self.stat.replace('1000 123456789', '2000 123456789'))
        result = self.sample()
        self.assertEqual(result, {'state': 'stopped', 'reason': 'PROCESS_IDENTITY_CHANGED'})

    def test_same_start_but_wrong_command_is_unavailable_instead_of_the_vm(self):
        (self.proc / '4242/cmdline').write_bytes(b'/usr/bin/other-program\0-name\0AgentOS-Windows11-metrics-owned\0')
        with self.assertRaises(metrics.MonitorError) as caught: self.sample()
        self.assertEqual(caught.exception.code, 'RUNTIME_OWNERSHIP_MISMATCH')

    def test_missing_process_and_zombie_are_stopped(self):
        (self.proc / '4242/stat').write_text(self.stat.replace(') S ', ') Z '))
        self.assertEqual(self.sample()['state'], 'stopped')
        (self.proc / '4242/stat').unlink()
        self.assertEqual(self.sample()['state'], 'stopped')

    def test_uninitialized_vm_metadata_is_stopped_without_creating_directories(self):
        self.vm['metaDir'] = str(self.root / 'missing-vm')
        self.assertEqual(self.sample()['state'], 'stopped')
        self.assertFalse(Path(self.vm['metaDir']).exists())

    def test_host_and_vm_ownership_are_both_required(self):
        (self.host / 'owner.json').write_text(json.dumps({'token': 'f' * 64}))
        with self.assertRaises(metrics.MonitorError) as caught: self.sample()
        self.assertEqual(caught.exception.code, 'RUNTIME_OWNERSHIP_MISMATCH')
        (self.host / 'owner.json').write_text(json.dumps({'token': self.token}))
        (self.meta / '.agentos-standard.json').write_text(json.dumps({'id': 'another-vm', 'owner': hashlib.sha256(self.token.encode()).hexdigest()}))
        with self.assertRaises(metrics.MonitorError) as caught: self.sample()
        self.assertEqual(caught.exception.code, 'RUNTIME_OWNERSHIP_MISMATCH')

    def test_exit_or_pid_reuse_between_stat_reads_discards_the_measurement(self):
        original = Path.read_text
        count = [0]
        def read(file, *args, **kwargs):
            if file == self.proc / '4242/stat':
                count[0] += 1
                if count[0] == 2: return self.stat.replace('1000 123456789', '3000 123456789')
            return original(file, *args, **kwargs)
        with patch.object(Path, 'read_text', read):
            self.assertEqual(self.sample()['state'], 'stopped')

    def test_invalid_state_or_negative_rss_never_becomes_a_zero_measurement(self):
        (self.proc / '4242/stat').write_text(self.stat.replace('123456789 131072', '123456789 -1'))
        with self.assertRaises(metrics.MonitorError): self.sample()
        (self.meta / 'state.json').write_text(json.dumps({'qemu': {'pid': True, 'start': '1000'}}))
        with self.assertRaises(metrics.MonitorError): self.sample()

    def test_boot_identity_prevents_counter_reuse_after_host_restart(self):
        first = self.sample()['processKey']
        (self.proc / 'sys/kernel/random/boot_id').write_text('ffffffff-bbbb-cccc-dddd-eeeeeeeeeeee')
        self.assertNotEqual(self.sample()['processKey'], first)

    def test_lifecycle_or_vm_lock_is_not_called(self):
        with patch.object(self.runner, 'dispatch', side_effect=AssertionError('lifecycle call')), patch.object(self.runner, 'vm_lock', side_effect=AssertionError('mutation lock')), patch.object(self.runner, 'qmp', side_effect=AssertionError('QMP call')):
            self.assertEqual(self.sample()['state'], 'running')

    def test_guest_status_uses_only_query_status_after_capabilities_and_handles_events(self):
        self.assertTrue(callable(getattr(metrics, 'query_guest_state', None)))
        queries = []
        replies = iter([b'{"QMP":{}}\n', b'{"event":"STOP"}\n', b'{"return":{}}\n', b'{"return":{"status":"paused","running":false}}\n'])
        class Stream:
            def readline(self, size): return next(replies)
            def write(self, value): queries.append(json.loads(value))
            def __enter__(self): return self
            def __exit__(self, *args): pass
        class Client:
            def __enter__(self): return self
            def __exit__(self, *args): pass
            def settimeout(self, value): pass
            def connect(self, value): pass
            def makefile(self, *args, **kwargs): return Stream()
        with patch.object(metrics.socket, 'socket', return_value=Client()):
            self.assertEqual(metrics.query_guest_state(self.vm), 'paused')
        self.assertEqual(queries, [{'execute': 'qmp_capabilities'}, {'execute': 'query-status'}])
        with patch.object(metrics.socket, 'socket', side_effect=OSError('unavailable')):
            self.assertIsNone(metrics.query_guest_state(self.vm))

    def test_missing_qmp_preserves_process_counters_and_unknown_guest_status(self):
        result = self.sample()
        self.assertIsNone(result['guestState'])
        self.assertEqual(result['hostResidentBytes'], 536870912)
        self.assertEqual(result['state'], 'running')

    def test_qmp_is_never_queried_for_a_reused_pid(self):
        self.assertTrue(callable(getattr(metrics, 'query_guest_state', None)))
        (self.proc / '4242/stat').write_text(self.stat.replace('1000 123456789', '2000 123456789'))
        with patch.object(metrics, 'query_guest_state', side_effect=AssertionError('foreign process QMP queried')):
            self.assertEqual(self.sample()['state'], 'stopped')

    def test_qmp_is_never_queried_before_command_identity_is_verified(self):
        (self.proc / '4242/cmdline').write_bytes(b'/usr/bin/foreign-program\0')
        with patch.object(metrics, 'query_guest_state', side_effect=AssertionError('unverified process QMP queried')):
            with self.assertRaises(metrics.MonitorError) as caught: self.sample()
            self.assertEqual(caught.exception.code, 'RUNTIME_OWNERSHIP_MISMATCH')

unittest.main(argv=['runtime-metrics-fixtures'], verbosity=2)
`;

const powershellFixtures = String.raw`
param([string]$HelperPath)
$ErrorActionPreference = 'Stop'
. $HelperPath
function Assert-Equal($Actual, $Expected, [string]$Name) {
  if ($Actual -cne $Expected) { throw "$Name failed" }
}
function Assert-Code([scriptblock]$Action, [string]$Code) {
  try { & $Action; throw 'Expected rejection was absent' } catch {
    if ($_.Exception.Message -cne $Code) { throw }
  }
}
$command = '"C:\Program Files\QEMU\qemu-system-x86_64.exe" -name "agentos-metrics-owned" -m 2048 -smp 2'
$arguments = @(Convert-AgentOsCommandLine -CommandLine $command)
Assert-Equal $arguments.Count 7 'Windows argv count'
Assert-Equal $arguments[0] 'C:\Program Files\QEMU\qemu-system-x86_64.exe' 'Quoted executable'
Assert-Equal $arguments[2] 'agentos-metrics-owned' 'Exact VM name'
$request = [pscustomobject]@{id='metrics-owned';pid=4242}
$start = [DateTime]::Parse('2026-11-15T01:00:00Z').ToUniversalTime()
$row = [pscustomobject]@{ProcessId=4242;ExecutablePath='C:\Program Files\QEMU\qemu-system-x86_64.exe';CommandLine=$command;CreationTimeUtc=$start}
$stats = [pscustomobject]@{Id=4242;ProcessName='qemu-system-x86_64';StartTimeUtc=$start;CpuTimeMs=1500.0;WorkingSetBytes=268435456L}
$query = { param($ProcessIdValue) $row }.GetNewClosure()
$reader = { param($ProcessIdValue) $stats }.GetNewClosure()
$sample = Get-AgentOsNativeSample -Request $request -QueryProcess $query -ReadProcess $reader
Assert-Equal $sample.state 'running' 'Owned process state'
Assert-Equal $sample.cpuTimeMs 1500.0 'Real CPU counter'
Assert-Equal $sample.hostResidentBytes 268435456L 'Working set bytes'
Assert-Equal $sample.allocatedCpus 2 'Actual vCPU allocation'
Assert-Equal $sample.configuredMb 2048 'Actual RAM allocation'
if ($sample.processKey -notmatch '^[a-f0-9]{64}$') { throw 'Private identity hash invalid' }
Assert-Equal $sample.guestState $null 'No invented guest state'
Write-Output 'PASS native argv parser and attributable counters'

$row.CommandLine = '"C:\Program Files\QEMU\qemu-system-x86_64.exe" -append agentos-metrics-owned -m 2048 -smp 2'
Assert-Code { Get-AgentOsNativeSample -Request $request -QueryProcess $query -ReadProcess $reader } 'RUNTIME_IDENTITY_UNAVAILABLE'
$row.CommandLine = $command + ' -name agentos-metrics-owned'
Assert-Code { Get-AgentOsNativeSample -Request $request -QueryProcess $query -ReadProcess $reader } 'RUNTIME_IDENTITY_UNAVAILABLE'
$row.CommandLine = $command.Replace('agentos-metrics-owned', 'agentos-metrics-owned-extra')
Assert-Code { Get-AgentOsNativeSample -Request $request -QueryProcess $query -ReadProcess $reader } 'RUNTIME_IDENTITY_UNAVAILABLE'
$row.CommandLine = $command
$row.ExecutablePath = 'C:\Program Files\other.exe'
Assert-Code { Get-AgentOsNativeSample -Request $request -QueryProcess $query -ReadProcess $reader } 'RUNTIME_IDENTITY_UNAVAILABLE'
$row.ExecutablePath = 'C:\Program Files\QEMU\qemu-system-x86_64.exe'
Write-Output 'PASS untagged names, substrings, duplicate names and foreign executable rejected'

$missing = Get-AgentOsNativeSample -Request $request -QueryProcess { param($ProcessIdValue) $null } -ReadProcess { throw 'Should not read another process' }
Assert-Equal $missing.state 'stopped' 'Absent process'
$row.CreationTimeUtc = $start.AddSeconds(-1)
$changed = Get-AgentOsNativeSample -Request $request -QueryProcess $query -ReadProcess $reader
Assert-Equal $changed.state 'stopped' 'PID reuse at first stats read'
Assert-Equal $changed.reason 'PROCESS_IDENTITY_CHANGED' 'PID reuse reason'
$row.CreationTimeUtc = $start
$script:reads = 0
$changedStats = [pscustomobject]@{Id=4242;ProcessName='qemu-system-x86_64';StartTimeUtc=$start.AddSeconds(1);CpuTimeMs=1.0;WorkingSetBytes=1L}
$changingReader = { param($ProcessIdValue) $script:reads++; if ($script:reads -gt 1) { $changedStats } else { $stats } }.GetNewClosure()
$changed = Get-AgentOsNativeSample -Request $request -QueryProcess $query -ReadProcess $changingReader
Assert-Equal $changed.state 'stopped' 'PID reuse during collection'
Write-Output 'PASS stopped process and creation-time/PID reuse boundaries'

$stats.CpuTimeMs = 0.0
$stats.WorkingSetBytes = 0L
$idle = Get-AgentOsNativeSample -Request $request -QueryProcess $query -ReadProcess $reader
Assert-Equal $idle.cpuTimeMs 0 'Measured idle counter'
Assert-Equal $idle.hostResidentBytes 0 'Measured empty working set'
$stats.CpuTimeMs = $null
Assert-Code { Get-AgentOsNativeSample -Request $request -QueryProcess $query -ReadProcess $reader } 'RUNTIME_SAMPLE_UNAVAILABLE'
$stats.CpuTimeMs = 0.0
$stats.WorkingSetBytes = $null
Assert-Code { Get-AgentOsNativeSample -Request $request -QueryProcess $query -ReadProcess $reader } 'RUNTIME_SAMPLE_UNAVAILABLE'
$stats.WorkingSetBytes = 0L
$bad = [pscustomobject]@{id='../escape';pid=4242}
Assert-Code { Get-AgentOsNativeSample -Request $bad -QueryProcess { throw 'Query must not run' } } 'RUNTIME_CONFIG_INVALID'
$bad = [pscustomobject]@{id='metrics-owned';pid='4242;Get-Process'}
Assert-Code { Get-AgentOsNativeSample -Request $bad -QueryProcess { throw 'Query must not run' } } 'RUNTIME_CONFIG_INVALID'
Write-Output 'PASS measured zero, unavailable counters and invalid requests'
`;

export async function runRuntimeMetricsPowerShellTests(test, { command = [which('powershell.exe')] } = {}) {
  await test('Runtime metrics PowerShell: real argv parser, process ownership, PID reuse and working set fixtures', async () => {
    const helper = fileURLToPath(new URL('../server/runtime-metrics.ps1', import.meta.url));
    assert.ok(fs.existsSync(helper), 'native Windows runtime metrics helper must be implemented');
    assert.ok(command[0], 'BLOCKED_ENV: PowerShell unavailable');
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'agentos-native-metrics-fixture-'));
    try {
      const file = path.join(folder, 'fixtures.ps1');
      fs.writeFileSync(file, powershellFixtures);
      const result = await run([...command, '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file, '-HelperPath', helper], { timeoutMs: 20000 });
      assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
      process.stdout.write(result.stdout);
    } finally { fs.rmSync(folder, { recursive: true, force: true }); }
  });
}

export async function runRuntimeMetricsPythonTests(test, { command, helperPath } = {}) {
  await test('Runtime metrics Python: owned /proc fixtures, parser, PID reuse, stopped state and read-only sampling', async () => {
    assert.ok(fs.existsSync(new URL('../server/runtime-metrics.py', import.meta.url)), 'read-only runtime metrics helper must be implemented');
    assert.ok(Array.isArray(command) && command.length > 0, 'provide an explicitly selected Python executable');
    const result = await run([...command, '-B', '-', helperPath], { input: pythonFixtures, timeoutMs: 20000 });
    assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
    process.stdout.write(result.stderr);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  let passed = 0, failed = 0;
  const test = async (name, fn) => {
    try { await fn(); passed++; process.stdout.write(`PASS ${name}\n`); }
    catch (error) { failed++; process.stderr.write(`FAIL ${name}\n${error.stack}\n`); }
  };
  await runRuntimeMonitorTests(test);
  if (process.argv.includes('--powershell-fixtures')) await runRuntimeMetricsPowerShellTests(test);
  const option = process.argv.indexOf('--python-wsl-fixtures');
  if (option !== -1) {
    const distro = process.argv[option + 1];
    assert.match(distro || '', /^agentos-qemu-host-[a-z0-9-]{4,40}$/);
    const wsl = which('wsl.exe');
    assert.ok(wsl, 'BLOCKED_ENV: WSL executable is unavailable');
    const list = await run([wsl, '--list', '--running', '--quiet']);
    assert.equal(list.code, 0, 'BLOCKED_ENV: cannot enumerate running WSL hosts');
    assert.ok(list.stdout.replaceAll('\0', '').split(/\r?\n/).map(value => value.trim()).includes(distro), 'BLOCKED_ENV: requested fixture host is not already running');
    const helper = fileURLToPath(new URL('../server/runtime-metrics.py', import.meta.url));
    const helperPath = helper.replace(/^([a-z]):[\\/]/i, (_, drive) => `/mnt/${drive.toLowerCase()}/`).replaceAll('\\', '/');
    await runRuntimeMetricsPythonTests(test, { command: [wsl, '-d', distro, '--exec', 'python3'], helperPath });
  }
  process.stdout.write(`Runtime monitor: PASS ${passed} · FAIL ${failed}\n`);
  if (failed) process.exitCode = 1;
}
