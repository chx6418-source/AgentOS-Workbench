// Read-only, attributable VM telemetry. A configured allocation is never a usage measurement.
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { fail, readJsonFile, run, which } from './util.js';

const HELPER = fileURLToPath(new URL('./runtime-metrics.py', import.meta.url));
const NATIVE_HELPER = fileURLToPath(new URL('./runtime-metrics.ps1', import.meta.url));
const ID = /^[a-z0-9][a-z0-9._-]{1,63}$/;
const CACHE_MS = 500;
const GUEST_STATES = new Set(['running', 'paused', 'suspended', 'prelaunch', 'shutdown', 'inmigrate', 'finish-migrate', 'postmigrate', 'restore-vm', 'save-vm', 'watchdog', 'guest-panicked', 'io-error', 'internal-error', 'colo', 'debug']);
const positiveInteger = value => Number.isSafeInteger(value) && value > 0;
const nonnegative = value => Number.isFinite(value) && value >= 0;
const round = value => Math.round(value * 100) / 100;

function wslPath(value) {
  const match = typeof value === 'string' && /^([a-z]):[\\/](.*)$/i.exec(value);
  if (!match || value.includes('\0')) throw fail('RUNTIME_CONFIG_INVALID', '虚拟机记录的路径无效');
  return `/mnt/${match[1].toLowerCase()}/${match[2].replaceAll('\\', '/')}`;
}

function emptySample(env) {
  return {
    id: env.id, state: 'unknown', guestState: null,
    cpu: { percent: null, allocatedCpus: positiveInteger(env.smp) ? env.smp : null, sampleMs: null },
    memory: { configuredMb: positiveInteger(env.memMb) ? env.memMb : null, hostResidentMb: null, guestUsedMb: null },
    sampledAt: new Date().toISOString(),
    limitations: ['GUEST_MEMORY_UNAVAILABLE: 未读取客户机内部已用内存。']
  };
}

/** clock() supplies monotonic milliseconds for caching, not wall-clock timestamps. */
export function createRuntimeMonitor({ registry, runImpl = run, whichImpl = which, platform = process.platform, clock = () => performance.now() } = {}) {
  if (!registry || typeof registry.get !== 'function') throw fail('INVALID_REQUEST', '运行采样需要环境注册表');
  const cache = new Map();
  const previous = new Map();
  const inFlight = new Map();
  const bindingFile = path.join(registry.home, 'windows11-host.json');

  async function observe(env, fingerprint) {
    const result = emptySample(env);
    const unavailable = (code, message, state = 'unknown') => {
      previous.delete(env.id);
      result.state = state;
      result.limitations.push(`${code}: ${message}`);
      return result;
    };
    const standard = env.runtime === 'wsl-standard';
    const native = !env.runtime || ['native', 'windows-native'].includes(env.runtime);
    if (platform !== 'win32' || env.backend !== 'qemu' || (!standard && !native)) {
      return unavailable('BACKEND_UNSUPPORTED', '此后端尚无可验证的逐台虚拟机采样；不使用宿主总量代替。');
    }
    let raw, bindingKey;
    if (native) {
      if (!positiveInteger(env.pid)) return unavailable('RUNTIME_IDENTITY_UNAVAILABLE', '缺少可验证的虚拟机进程标识；请在正常启动后采样。');
      const powershell = whichImpl('powershell.exe') || whichImpl('pwsh.exe');
      if (!powershell) return unavailable('RUNTIME_SAMPLE_UNAVAILABLE', '当前无法读取 Windows 进程资源。');
      try {
        const response = await runImpl([powershell, '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', NATIVE_HELPER], { input: JSON.stringify({ id: env.id, pid: env.pid }), timeoutMs: 10000 });
        const body = JSON.parse(response.stdout);
        if (response.code !== 0 || body?.ok !== true) {
          if (body?.code === 'RUNTIME_IDENTITY_UNAVAILABLE') return unavailable('RUNTIME_IDENTITY_UNAVAILABLE', '当前进程没有匹配的虚拟机身份标记；早期启动的环境需正常重启后才能采样。');
          return unavailable('RUNTIME_SAMPLE_UNAVAILABLE', '未取得通过身份校验的 Windows 进程采样。');
        }
        raw = body.result;
        bindingKey = `native:${env.pid}`;
      } catch { return unavailable('RUNTIME_SAMPLE_UNAVAILABLE', 'Windows 进程采样暂时不可用。'); }
    } else {
    let host;
    try {
      host = readJsonFile(bindingFile);
      if (!/^agentos-qemu-host-[a-z0-9-]{4,40}$/.test(host?.distro || '') || !/^[a-f0-9]{64}$/.test(host?.ownerToken || '')) throw Error('invalid binding');
    } catch {
      return unavailable('HOST_BINDING_UNAVAILABLE', '专属主机绑定缺失或无效。');
    }
    const wsl = whichImpl('wsl.exe') || whichImpl('wsl');
    if (!wsl) return unavailable('HOST_STATUS_UNAVAILABLE', '当前无法读取 WSL 主机状态。');
    let list;
    try { list = await runImpl([wsl, '--list', '--running', '--quiet'], { timeoutMs: 5000 }); }
    catch { return unavailable('HOST_STATUS_UNAVAILABLE', '当前无法读取 WSL 主机状态。'); }
    if (list.code !== 0) return unavailable('HOST_STATUS_UNAVAILABLE', '当前无法读取 WSL 主机状态。');
    // WSL versions may return UTF-16LE even through a UTF-8 pipe. Owned distro names are ASCII.
    const names = String(list.stdout || '').replaceAll('\0', '').replace(/^\uFEFF/, '').split(/\r?\n/).map(value => value.trim());
    if (!names.includes(host.distro)) return unavailable('HOST_STOPPED', '专属主机当前未运行，本次跳过采样。', 'stopped');
    let request;
    try {
      request = {
        ownerToken: host.ownerToken,
        vm: { id: env.id, diskFile: wslPath(env.diskFile), metaDir: wslPath(path.join(env.storageDir || path.join(registry.home, 'disks', env.id), 'windows11-standard')), memMb: env.memMb ?? 6144, smp: env.smp ?? 2, uuid: env.vmUuid || null }
      };
    } catch { return unavailable('RUNTIME_CONFIG_INVALID', '虚拟机运行记录无效，无法确认采样对象。'); }
    try {
      const response = await runImpl([wsl, '-d', host.distro, '--user', 'root', '--exec', 'python3', '-B', wslPath(HELPER)], { input: JSON.stringify(request), timeoutMs: 5000 });
      const body = JSON.parse(response.stdout);
      if (response.code !== 0 || body?.ok !== true) {
        return unavailable(body?.code === 'RUNTIME_OWNERSHIP_MISMATCH' ? 'RUNTIME_OWNERSHIP_MISMATCH' : 'RUNTIME_SAMPLE_UNAVAILABLE', '未取得通过归属校验的运行采样。');
      }
      raw = body.result;
      bindingKey = `${host.distro}:${host.ownerToken}`;
    } catch { return unavailable('RUNTIME_SAMPLE_UNAVAILABLE', '运行采样暂时不可用。'); }
    }
    if (raw?.state === 'stopped') return unavailable('VM_STOPPED', '已确认原虚拟机进程未运行。', 'stopped');
    if (raw?.state !== 'running' || !/^[a-f0-9]{64}$/.test(raw.processKey || '') || !nonnegative(raw.cpuTimeMs) || !nonnegative(raw.monotonicMs) || !Number.isSafeInteger(raw.hostResidentBytes) || raw.hostResidentBytes < 0 || !positiveInteger(raw.allocatedCpus) || !positiveInteger(raw.configuredMb)) {
      return unavailable('RUNTIME_SAMPLE_UNAVAILABLE', '运行计数不可用或格式无效。');
    }
    result.state = 'running';
    result.guestState = GUEST_STATES.has(raw.guestState) ? raw.guestState : null;
    if (result.guestState === null) result.limitations.push('GUEST_STATE_UNAVAILABLE: 当前未取得客户机内部运行状态；保留已验证的进程资源采样。');
    result.cpu.allocatedCpus = raw.allocatedCpus;
    result.memory.configuredMb = raw.configuredMb;
    result.memory.hostResidentMb = round(raw.hostResidentBytes / 1048576);
    result.limitations.push('CPU_PROCESS_NORMALIZED: CPU 为 QEMU 进程 CPU 时间增量 ÷ 采样时长 ÷ 分配的 vCPU 数；含设备模拟开销，可能超过 100%。', `MEMORY_RSS_ONLY: 内存为这台 QEMU 进程的${standard ? ' Linux RSS' : ' Windows 工作集'}（MiB），包括模拟开销，不等于客户机已用内存。`, 'RUN_STATE_PROCESS_ONLY: 运行状态表示已验证的虚拟机进程存在，不代表客户机已完成启动或服务健康。');
    const prior = previous.get(env.id);
    const elapsed = prior ? raw.monotonicMs - prior.monotonicMs : 0;
    const delta = prior ? raw.cpuTimeMs - prior.cpuTimeMs : -1;
    if (prior && prior.fingerprint === fingerprint && prior.bindingKey === bindingKey && prior.processKey === raw.processKey && prior.allocatedCpus === raw.allocatedCpus && elapsed > 0 && delta >= 0) {
      result.cpu.percent = round(delta / elapsed / raw.allocatedCpus * 100);
      result.cpu.sampleMs = round(elapsed);
    } else {
      result.limitations.push(prior ? 'CPU_SAMPLE_RESET: 进程身份或采样计数已变化，等待下一次有效采样。' : 'CPU_WARMUP: 首次采样尚无时间增量，等待下一次采样。');
    }
    previous.set(env.id, { fingerprint, bindingKey, processKey: raw.processKey, allocatedCpus: raw.allocatedCpus, monotonicMs: raw.monotonicMs, cpuTimeMs: raw.cpuTimeMs });
    result.sampledAt = new Date().toISOString();
    return result;
  }

  return {
    async sample(input) {
      if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => key !== 'id') || typeof input.id !== 'string' || !ID.test(input.id)) throw fail('INVALID_REQUEST', '运行采样只接受环境 id');
      const env = registry.get(input.id);
      const fingerprint = JSON.stringify([env.backend, env.runtime, env.diskFile, env.storageDir, env.smp, env.memMb, env.vmUuid, env.pid]);
      const pending = inFlight.get(env.id);
      if (pending) {
        if (pending.fingerprint !== fingerprint) { await pending.promise; return this.sample(input); }
        return structuredClone(await pending.promise);
      }
      const now = clock();
      const cached = cache.get(env.id);
      if (cached?.fingerprint === fingerprint && now >= cached.at && now - cached.at < CACHE_MS) return structuredClone(cached.result);
      if (cached && (cached.fingerprint !== fingerprint || now < cached.at)) previous.delete(env.id);
      const promise = observe(env, fingerprint);
      inFlight.set(env.id, { fingerprint, promise });
      try {
        const result = await promise;
        cache.set(env.id, { fingerprint, at: clock(), result });
        return structuredClone(result);
      } finally { inFlight.delete(env.id); }
    }
  };
}
