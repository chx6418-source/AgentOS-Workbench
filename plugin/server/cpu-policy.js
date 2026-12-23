// Windows host CPU classification and process-scoped, non-exclusive scheduling.
// https://learn.microsoft.com/en-us/windows/win32/api/winnt/ns-winnt-system_cpu_set_information
// https://learn.microsoft.com/en-us/windows/win32/procthread/cpu-sets
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {fail, run} from './util.js';

const SCRIPT = fileURLToPath(new URL('../scripts/cpu-topology.ps1', import.meta.url));
const PREFERENCES = ['auto', 'performance', 'efficiency'];
const validInteger = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;
const available = (cpu) => !cpu.allocated || cpu.allocatedToTargetProcess;
const numericSort = (a, b) => a - b;
const sameIds = (a, b) => {
  if (a.length !== b.length) return false;
  const left = [...a].sort(numericSort), right = [...b].sort(numericSort);
  return left.every((id, i) => id === right[i]);
};

function unsupported(platform, reason) {
  return {supported:false,platform,source:'windows-cpu-sets',hybrid:false,logicalProcessors:0,physicalCores:0,classes:[],cpuSets:[],reason};
}

function summarize(cpuSets) {
  if (!Array.isArray(cpuSets) || !cpuSets.length || cpuSets.length > 65536) throw Error('CPU Set data is missing');
  const seenIds = new Set(), seenLocations = new Set();
  const normalized = cpuSets.map((cpu) => {
    if (!cpu || !validInteger(cpu.id, 0, 0xffffffff) || !validInteger(cpu.group, 0, 65535)
        || !validInteger(cpu.logicalProcessorIndex, 0, 255) || !validInteger(cpu.coreIndex, 0, 255)
        || !validInteger(cpu.efficiencyClass, 0, 255)
        || ['parked','allocated','allocatedToTargetProcess'].some((key) => typeof cpu[key] !== 'boolean')) throw Error('CPU Set record is invalid');
    const location = `${cpu.group}:${cpu.logicalProcessorIndex}`;
    if (seenIds.has(cpu.id) || seenLocations.has(location)) throw Error('CPU Set records are duplicated');
    seenIds.add(cpu.id);seenLocations.add(location);
    return {id:cpu.id,group:cpu.group,logicalProcessorIndex:cpu.logicalProcessorIndex,coreIndex:cpu.coreIndex,
      efficiencyClass:cpu.efficiencyClass,parked:cpu.parked,allocated:cpu.allocated,allocatedToTargetProcess:cpu.allocatedToTargetProcess};
  }).sort((a,b) => a.group-b.group || a.logicalProcessorIndex-b.logicalProcessorIndex);
  const values = [...new Set(normalized.map((cpu) => cpu.efficiencyClass))].sort(numericSort);
  const classes = values.map((efficiencyClass) => {
    const members = normalized.filter((cpu) => cpu.efficiencyClass === efficiencyClass);
    return {efficiencyClass,logicalProcessors:members.length,physicalCores:new Set(members.map((cpu) => `${cpu.group}:${cpu.coreIndex}`)).size,
      availableLogicalProcessors:members.filter(available).length,cpuSetIds:members.filter(available).map((cpu) => cpu.id).sort(numericSort)};
  });
  return {supported:true,platform:'win32',source:'windows-cpu-sets',hybrid:values.length>1,logicalProcessors:normalized.length,
    physicalCores:new Set(normalized.map((cpu) => `${cpu.group}:${cpu.coreIndex}`)).size,classes,cpuSets:normalized,
    reason:values.length>1 ? null : 'Windows 未报告不同的 CPU 能效等级；仅支持自动调度。'};
}

function command(action, extra = []) {
  const powershell = path.win32.join(process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return [powershell,'-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',SCRIPT,'-Action',action,...extra];
}

/** Read-only host query. Failures disable class selection without inventing P/E cores. */
export async function detectCpuPolicy({runImpl = run, platform = process.platform} = {}) {
  if (platform !== 'win32') return unsupported(platform, '当前仅支持检测 Windows 宿主的 CPU 能效等级；使用自动调度。');
  try {
    const result = await runImpl(command('detect'), {timeoutMs:15000});
    if (result.code !== 0) return unsupported(platform, 'Windows CPU Sets 查询不可用；使用自动调度。');
    return summarize(JSON.parse(String(result.stdout).replace(/^\uFEFF/, '').trim()).cpuSets);
  } catch {
    return unsupported(platform, '无法可靠读取 Windows CPU 拓扑；使用自动调度。');
  }
}

/** vCPU count and host scheduling pool are separate: a class selects its whole available pool. */
export function validateCpuChoice({backend, runtime, preference = 'auto', cpus, topology} = {}) {
  if (!PREFERENCES.includes(preference)) throw fail('INVALID_CPU_PREFERENCE', 'CPU 调度请选择自动、性能核偏好或能效核偏好。');
  const standard = runtime === 'wsl-standard';
  const min = standard ? 2 : 1, max = standard ? 16 : 32;
  if (!validInteger(cpus, min, max)) throw fail('INVALID_CPU_COUNT', `虚拟 CPU 数量必须为 ${min}–${max} 的整数。`);
  if (preference === 'auto') return {preference,cpus,cpuSetIds:[],efficiencyClass:null,method:'automatic',scope:'process-default',exclusive:false};
  if (standard || backend !== 'qemu') throw fail('CPU_POLICY_UNSUPPORTED', standard
    ? 'Windows 标准运行时使用 WSL，无法将单台虚拟机可靠绑定到宿主大小核；请选择自动调度。'
    : '此后端不支持独立的宿主 CPU 核型偏好；请选择自动调度。');
  let verified;
  try { if (topology?.supported === true && topology.platform === 'win32') verified = summarize(topology.cpuSets); } catch { /* Fail closed below. */ }
  if (!verified?.hybrid) throw fail('CPU_POLICY_UNSUPPORTED', '宿主未提供可验证的不同 CPU 能效等级；请选择自动调度。');
  // Microsoft documents larger EfficiencyClass as faster and less power-efficient.
  const selected = preference === 'performance' ? verified.classes.at(-1) : verified.classes[0];
  if (cpus > selected.availableLogicalProcessors) throw fail('CPU_COUNT_EXCEEDS_CLASS', `所选核型可用逻辑处理器为 ${selected.availableLogicalProcessors} 个；请减少虚拟 CPU 数量或选择自动调度。`);
  return {preference,cpus,cpuSetIds:[...selected.cpuSetIds],efficiencyClass:selected.efficiencyClass,
    method:'windows-cpu-sets',scope:'process-default',exclusive:false};
}

/**
 * Only call immediately after the owned native QEMU child starts. The helper
 * holds its process handle, checks image and exact -name argv, rechecks live
 * CPU Sets, applies the preference and reads it back through that same handle.
 * It never targets WSL/vmmem, changes host-wide affinity, or reserves cores.
 */
export async function applyOwnedCpuPolicy(env, pid, selection, {runImpl = run, platform = process.platform} = {}) {
  if (selection?.preference === 'auto') return {...selection,applied:false};
  if (platform !== 'win32' || env?.backend !== 'qemu' || env?.runtime === 'wsl-standard') throw fail('CPU_POLICY_UNSUPPORTED', '此运行时不能应用 Windows 原生 QEMU CPU 核型偏好。');
  const ids = selection?.cpuSetIds;
  if (!/^[a-z0-9][a-z0-9._-]{1,63}$/.test(env?.id || '') || !validInteger(pid, 1, 0x7fffffff)
      || typeof env.qemuBinary !== 'string' || !path.win32.isAbsolute(env.qemuBinary) || /[\0\r\n]/.test(env.qemuBinary)
      || !/^qemu-system-[a-z0-9_-]+\.exe$/i.test(path.win32.basename(env.qemuBinary))
      || !['performance','efficiency'].includes(selection?.preference) || selection?.method !== 'windows-cpu-sets'
      || selection?.scope !== 'process-default' || selection?.exclusive !== false
      || !validInteger(selection?.cpus, 1, 32) || !validInteger(selection?.efficiencyClass, 0, 255)
      || !Array.isArray(ids) || ids.length < selection.cpus || ids.length > 65536 || ids.some((id) => !validInteger(id, 0, 0xffffffff))
      || new Set(ids).size !== ids.length) throw fail('CPU_POLICY_TARGET_INVALID', 'CPU 调度目标或 CPU Sets 无法验证；未修改任何进程。');
  let result;
  try {
    result = await runImpl(command('apply', ['-TargetPid',String(pid),'-ExpectedName',`agentos-${env.id}`,
      '-ExpectedExecutable',env.qemuBinary,'-CpuSetIds',ids.join(','),'-ExpectedEfficiencyClass',String(selection.efficiencyClass),
      '-Preference',selection.preference,'-MinimumLogicalProcessors',String(selection.cpus)]), {timeoutMs:15000});
    if (result.code !== 0) throw Error('CPU Sets helper refused target or scheduling policy');
    const report = JSON.parse(String(result.stdout).replace(/^\uFEFF/, '').trim());
    if (report.applied !== true || report.pid !== pid || !Array.isArray(report.cpuSetIds) || !sameIds(report.cpuSetIds, ids)) throw Error('CPU Sets readback did not match');
    return {...selection,cpuSetIds:[...ids],applied:true,pid};
  } catch {
    throw fail('CPU_POLICY_APPLY_FAILED', '无法验证或应用此 QEMU 进程的 CPU 核型偏好；请重新读取宿主 CPU 信息并重试。');
  }
}
