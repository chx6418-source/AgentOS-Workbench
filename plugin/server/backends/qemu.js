// AgentOS 插件 —— QEMU 后端（全平台，覆盖"所有系统"的关键后端）。
//
// 两种 env 形态：
//   cloud  —— 官方云镜像 + cloud-init seed（本插件生成）→ 全自动装机，SSH 管控
//   guided —— 用户自备 ISO（如 Windows）→ 引导式装机（带显示窗口），装好 SSH 后 attach
//
// 安全默认：QEMU 用户态网络（slirp），hostfwd 只绑 127.0.0.1；
// 零宿主目录直通（无 -virtfs / 无 -drive file=fat:）；快照走 qemu-img 内置快照。
import crypto from 'node:crypto';
import {sendWindowsDesktopText} from '../windows-desktop.js';
import {createLinuxDesktopControl} from '../linux-desktop-control.js';
import {detectCpuPolicy,validateCpuChoice,applyOwnedCpuPolicy} from '../cpu-policy.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { fail, findFreePort, run, runOk, which, quoteGuestPath } from '../util.js';
import { buildSeedIso, cloudInitFiles } from './iso9660.js';
import { createWindows11Runtime } from '../windows11.js';
import {buildWindowsDisplayMedia,WINDOWS_DISPLAY_PROFILE} from '../windows-display.js';
import {privateWindowsCleanup} from '../windows-install.js';
import {isWindowsGuest, windowsCommand, powershellLiteral, WINDOWS_IDENTITY_COMMAND, parseWindowsIdentity} from '../windows-guest.js';
import {transferHostPath,sftpPath} from '../guest-transfer.js';

const DEVNULL_KNOWN_HOSTS = process.platform === 'win32' ? 'NUL' : '/dev/null';

function qemuBinaryFor(arch = 'x86_64', whichImpl = which, display = false) {
  if (display && process.platform === 'win32') {
    const gui = whichImpl(`qemu-system-${arch}w`);
    if (gui) return gui;
  }
  const found = whichImpl(`qemu-system-${arch}`);
  if (!found) throw fail('TOOL_MISSING', `找不到 qemu-system-${arch}（qemu 未安装或不在 PATH）`);
  return found;
}

function qemuImgBinary(whichImpl = which) {
  const found = whichImpl('qemu-img');
  if (!found) throw fail('TOOL_MISSING', '找不到 qemu-img（qemu 未安装或不在 PATH）');
  return found;
}

function checkBootArtifacts(env) {
  const files=[['系统磁盘',env.diskFile],...(env.seedFile?[['初始化光盘',env.seedFile]]:[]),
    ...(env.isoFile&&env.installationMediaAttached!==false?[['安装光盘',env.isoFile]]:[]),...(env.keyFile?[['连接密钥',env.keyFile]]:[])];
  for(const [label,file] of files){
    try{if(!fs.lstatSync(file).isFile()||fs.lstatSync(file).isSymbolicLink())throw Error('not a regular owned file');fs.accessSync(file,fs.constants.R_OK);}
    catch{throw fail('BOOT_ARTIFACT_MISSING',`${label}尚未准备好或文件已被移动：${file}。创建可能已中断，未启动 QEMU；请先完成环境创建。`);}
  }
}

export function accelFor(platform = process.platform) {
  if (platform === 'win32') return 'whpx';
  if (platform === 'linux') return 'kvm';
  if (platform === 'darwin') return 'hvf';
  return 'tcg';
}

/**
 * 组装 QEMU 启动 argv（纯函数，测试锁定安全默认）。
 * 必须保持：hostfwd 只绑 127.0.0.1；无任何宿主目录直通。
 */
export function buildQemuArgs({ env, qemuBin, accel, display = false }) {
  if (!env.diskFile) throw fail('INVALID_ENV', 'qemu env 缺少 diskFile');
  const runtimePath = (file) => {
    if (!env.storageDir || !file) return file;
    const relative = path.relative(env.storageDir, file);
    return !relative.startsWith('..') && !path.isAbsolute(relative) ? relative : file;
  };
  const args = [
    qemuBin,
    ...(env.id?['-name',`agentos-${env.id}`]:[]),
    '-accel', accel,
    '-m', String(env.memMb || 2048),
    '-smp', String(env.smp || 2),
    '-drive', `file=${String(runtimePath(env.diskFile)).replace(/,/g, ',,')},format=qcow2,if=virtio`,
    // QEMU 官方 restrict=on 禁 Guest 连接宿主/外网，但保留显式配置的 loopback SSH hostfwd。
    '-nic', `user,restrict=${env.networkMode === 'nat' ? 'off' : 'on'},ipv6=off,model=virtio-net-pci,hostfwd=tcp:127.0.0.1:${env.sshPort}-:22`,
    '-serial', `file:${runtimePath(env.serialLog)}`,
    '-pidfile', runtimePath(env.pidFile)
  ];
  if (env.seedFile) args.push('-drive', `file=${String(runtimePath(env.seedFile)).replace(/,/g, ',,')},media=cdrom,readonly=on`);
  if (env.isoFile && env.installationMediaAttached !== false) {
    args.push('-drive', `file=${String(runtimePath(env.isoFile)).replace(/,/g, ',,')},media=cdrom,readonly=on`, '-boot', 'order=cd');
  }
  if (display) args.push('-device', 'qemu-xhci,id=agentos-usb', '-device', 'usb-tablet,bus=agentos-usb.0', '-display', 'gtk,gl=off,grab-on-hover=off');
  else args.push('-display', 'none');
  return args;
}

async function spawnQemu(argv, { spawnDetached, cwd, stderrFile, visible }) {
  const child = spawnDetached(argv, { cwd, stderrFile, visible });
  let startError = null;
  // 3 秒内退出 = 启动失败（参数/accel 错误），由调用方决定降级重试
  const earlyExit = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), 3000);
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve(code === null || code === undefined ? 0 : code);
    });
    child.once('error', (error) => {
      clearTimeout(timer); startError = error.message; resolve(-1);
    });
  });
  return { child, earlyExit, startError };
}

function killTree(pid, runImpl = run) {
  if (process.platform === 'win32') {
    return runImpl(['taskkill', '/PID', String(pid), '/T', '/F'], { timeoutMs: 30_000 });
  }
  try {
    process.kill(Number(pid), 'SIGTERM');
    setTimeout(() => {
      try { process.kill(Number(pid), 'SIGKILL'); } catch { /* 已退出，正常 */ }
    }, 3000);
    return Promise.resolve({ code: 0 });
  } catch (error) {
    return Promise.resolve({ code: -1, stderr: String(error && error.message) });
  }
}

export function createQemuBackend({ registry = null, whichImpl = which, runImpl = run, runOkImpl = runOk, spawnDetached = null, findPortImpl = findFreePort, now = () => new Date(), canOpenDisplay = () => true, transferRoot=process.env.AGENTOS_TRANSFER_ROOT } = {}) {
  if (typeof spawnDetached !== 'function') {
    throw fail('INVALID_BACKEND', 'qemu 后端需要 spawnDetached（默认走 node:child_process，测试可注入）');
  }
  if (!registry) throw fail('INVALID_BACKEND', 'qemu 后端需要 registry');
  let standardRuntime;
  const standard = () => standardRuntime ||= createWindows11Runtime({ registry, runImpl, whichImpl, canOpenDisplay });
  const usesStandard = (env) => process.platform === 'win32' && env.kind === 'guided' && (env.runtime === 'wsl-standard' || env.image === 'qemu-windows-11-eval');

  /** prepare 之前 env 还没有 diskFile（prepare 就是建盘的），只校验 registry 上下文。 */
  function requirePaths(env) {
    if (!registry || !registry.paths) throw fail('INVALID_ENV', 'qemu 后端缺少 registry 上下文');
    if (env.storageDir) {
      const paths = {};
      for (const key of ['images', 'disks', 'keys', 'logs']) {
        paths[key] = path.join(env.storageDir, key);
        fs.mkdirSync(paths[key], { recursive: true, mode: 0o700 });
      }
      return paths;
    }
    return registry.paths;
  }

  /** start/exec 等操作型方法要求 env 已经建盘。 */
  function requireDisk(env) {
    if (!env.diskFile) throw fail('INVALID_ENV', 'qemu env 缺少 diskFile（尚未 create）');
    return env.diskFile;
  }

  async function ensureKeyPair(env) {
    const keyFile = path.join(env.storageDir || registry.home, 'keys', `${env.id}`);
    const pubFile = `${keyFile}.pub`;
    if (!fs.existsSync(keyFile)) {
      fs.mkdirSync(path.dirname(keyFile), { recursive: true });
      const keygen = whichImpl('ssh-keygen');
      if (!keygen) throw fail('TOOL_MISSING', '缺少 OpenSSH 密钥生成工具，请先准备环境');
      await runOkImpl([keygen, '-t', 'ed25519', '-N', '', '-q', '-f', keyFile], { timeoutMs: 60_000 });
    }
    return { keyFile, publicKey: fs.readFileSync(pubFile, 'utf8').trim() };
  }

  function sshArgs(env, extra = []) {
    const client = whichImpl('ssh');
    if (!client) throw fail('TOOL_MISSING', '缺少 OpenSSH 客户端，请先准备环境');
    const windows = isWindowsGuest(env);
    const user = env.sshUser || (windows ? '' : 'root');
    if (!/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}$/.test(user)) throw fail('INVALID_SSH_USER','请配置有效的 Guest 本地 SSH 用户名');
    if (windows) {
      for (const file of [env.keyFile,env.knownHostsFile]) {
        if (!file || /[\0\r\n"%$~]/.test(file) || !path.isAbsolute(file) || !fs.existsSync(file) || !fs.statSync(file).isFile())
          throw fail('SSH_CONFIGURATION_REQUIRED','Windows 连接需要本机私钥和已确认的 known_hosts 文件');
      }
    }
    return [
      client, ...(windows ? ['-F',DEVNULL_KNOWN_HOSTS,'-o','ProxyCommand=none','-o','ProxyJump=none','-o','PermitLocalCommand=no','-o','IdentityAgent=none','-o',`GlobalKnownHostsFile=${DEVNULL_KNOWN_HOSTS}`] : []), ...(env.keyFile ? ['-i', env.keyFile] : []),
      '-p', String(env.sshPort),
      '-o', `StrictHostKeyChecking=${windows ? 'yes' : 'no'}`,
      '-o', `UserKnownHostsFile=${env.knownHostsFile ? '"'+env.knownHostsFile.replaceAll('\\','/').replaceAll('"','\\"')+'"' : DEVNULL_KNOWN_HOSTS}`,
      ...(windows ? ['-o',`HostKeyAlias=agentos-${env.id}`] : []),
      '-o', 'BatchMode=yes',
      '-o', 'IdentitiesOnly=yes',
      ...(windows ? ['-o','PasswordAuthentication=no','-o','KbdInteractiveAuthentication=no','-o','UpdateHostKeys=no'] : []),
      '-o', 'ForwardAgent=no',
      '-o', 'ClearAllForwardings=yes',
      '-o', 'ConnectTimeout=10',
      ...extra,
      '--', `${user}@127.0.0.1`
    ];
  }

  async function isSshAlive(env) {
    const result = await runImpl([...sshArgs(env), isWindowsGuest(env) ? windowsCommand(WINDOWS_IDENTITY_COMMAND) : 'true'], { timeoutMs: 30_000 });
    return result.code === 0;
  }

  async function waitSsh(env, waitMs) {
    const deadline = Date.now() + waitMs;
    let lastError = '未尝试';
    while (Date.now() < deadline) {
      if (await isSshAlive(env)) return true;
      lastError = 'SSH 未就绪';
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
    return false;
  }

  async function transfer(env,hostPath,guestPath,download) {
    const local=transferHostPath(hostPath,transferRoot,{download});
    if(!isWindowsGuest(env) || !env.sshReady)throw fail('NOT_ATTACHED','二进制传输需要已验证的 Windows SSH 连接');
    if(!/^[A-Za-z]:[\\/]/.test(guestPath || ''))throw fail('INVALID_TRANSFER_PATH','Guest 文件必须使用 Windows 完整路径');
    const client=whichImpl('sftp');if(!client)throw fail('TOOL_MISSING','找不到 OpenSSH SFTP 客户端');
    const ssh=sshArgs(env);const options=ssh.slice(1,-2);options[options.indexOf('-p')]='-P';
    const staging=download?`${local}.agentos-part-${crypto.randomBytes(5).toString('hex')}`:null;
    try {
      const batch=download?`get ${sftpPath(guestPath)} ${sftpPath(staging)}\n`:`put ${sftpPath(local)} ${sftpPath(guestPath)}\n`;
      const result=await runImpl([client,'-b','-',...options,'--',`${env.sshUser}@127.0.0.1`],{input:batch,timeoutMs:870_000});
      if(result.code!==0 || result.timedOut || result.missing)throw fail('TRANSFER_FAILED',String(result.stderr || '文件传输失败').slice(-500));
      if(download){fs.copyFileSync(staging,local,fs.constants.COPYFILE_EXCL);fs.unlinkSync(staging);}
      return {hostPath:local,guestPath,bytes:fs.statSync(local).size,direction:download?'download':'upload'};
    } finally { if(staging && fs.existsSync(staging))fs.unlinkSync(staging); }
  }

  return {
    id: 'qemu',
    async openDisplay(env) { if(!usesStandard(env))throw fail('UNSUPPORTED_DESKTOP','此入口支持标准 Windows 的 TigerVNC 桌面');return standard().openDisplay(env); },
    async screenshot(env){if(!usesStandard(env))return createLinuxDesktopControl({exec:(...args)=>this.exec(...args)}).screenshot(env);return standard().screenshot(env);},
    async activateInstallationBoot(env){if(!usesStandard(env))throw fail('UNSUPPORTED_INSTALL','自动引导仅支持新建 Windows 标准环境');return standard().activateInstallationBoot(env);},
    async desktopInput(env,input){
      if(!usesStandard(env))return createLinuxDesktopControl({exec:(...args)=>this.exec(...args)}).input(env,input);
      if(input.action==='text')return sendWindowsDesktopText(env,input,(...args)=>this.exec(...args));
      return standard().desktopInput(env,input);
    },
    async uploadFile(env,hostPath,guestPath) { return transfer(env,hostPath,guestPath,false); },
    async downloadFile(env,guestPath,hostPath) { return transfer(env,hostPath,guestPath,true); },

    artifactPaths(env) {
      const paths = requirePaths(env);
      return {
        diskFile: path.join(paths.disks, `${env.id}.qcow2`),
        serialLog: path.join(paths.logs, `${env.id}-serial.log`),
        pidFile: path.join(paths.disks, `${env.id}.pid`),
        ...(env.kind === 'guided' ? {} : {
          seedFile: path.join(paths.disks, `${env.id}-seed.iso`),
          keyFile: path.join(env.storageDir || registry.home, 'keys', env.id)
        })
      };
    },

    /** cloud 形态建盘：qemu-img（有基础镜像则用 backing file，秒建）+ seed ISO + 密钥对。 */
    async prepare(env, { baseImageFile = null, diskGb = 20, hostname = null, sshPublicKey = null } = {}) {
      const paths = requirePaths(env);
      const diskFile = path.join(paths.disks, `${env.id}.qcow2`);
      const args = [qemuImgBinary(whichImpl), 'create', '-f', 'qcow2'];
      if (baseImageFile) args.push('-b', baseImageFile, '-F', 'qcow2');
      args.push(diskFile, `${diskGb}G`);
      await runOkImpl(args, { timeoutMs: 120_000 });

      const key = await ensureKeyPair(env);
      const password = `agentos-${crypto.randomBytes(6).toString('hex')}`;
      const seedFile = path.join(paths.disks, `${env.id}-seed.iso`);
      const serialLog = path.join(paths.logs, `${env.id}-serial.log`);
      const pidFile = path.join(paths.disks, `${env.id}.pid`);
      const iso = buildSeedIso({
        files: cloudInitFiles({
          instanceId: env.id,
          hostname: hostname || env.id,
          rootPassword: password,
          sshPublicKey: sshPublicKey || key.publicKey
        }),
        now
      });
      fs.writeFileSync(seedFile, iso);
      return { diskFile, seedFile, keyFile: key.keyFile, serialLog, pidFile, rootPassword: password };
    },

    /** guided 形态：用户自备 ISO，只建盘（装机由用户在显示窗口完成）。 */
    async prepareGuided(env, { isoFile, diskGb = 64 } = {}) {
      const paths = requirePaths(env);
      if (!isoFile || !fs.existsSync(isoFile)) throw fail('ISO_MISSING', `找不到用户提供的 ISO：${isoFile}`);
      const diskFile = path.join(paths.disks, `${env.id}.qcow2`);
      if(fs.existsSync(diskFile))throw fail('DISK_EXISTS','系统盘已存在，不会覆盖或重新分区');
      let displayMedia=null;
      if (usesStandard(env)) {
        const host=await standard().probe();
        if(!host.available)throw fail('WINDOWS11_HOST_REQUIRED', '请先准备 Windows 标准运行环境（UEFI Secure Boot + TPM 2.0）');
        if(env.graphics==='qxl'&&!host.qxl)throw fail('WINDOWS11_HOST_REQUIRED','请重新准备 Windows 标准环境，补齐 QXL 显示模块');
        if(env.windowsDisplayProfile===WINDOWS_DISPLAY_PROFILE)displayMedia=buildWindowsDisplayMedia();
      }
      await runOkImpl([qemuImgBinary(whichImpl), 'create', '-f', 'qcow2', diskFile, `${diskGb}G`], { timeoutMs: 120_000 });
      const meta = {
        diskFile,
        isoFile,
        freshDisk: {uuid:crypto.randomUUID(),sha256:crypto.createHash('sha256').update(fs.readFileSync(diskFile)).digest('hex')},
        serialLog: path.join(paths.logs, `${env.id}-serial.log`),
        pidFile: path.join(paths.disks, `${env.id}.pid`)
      };
      if(displayMedia){
        meta.displayDriverIso=path.join(paths.disks,`${env.id}-display.iso`);
        fs.writeFileSync(meta.displayDriverIso,displayMedia.iso,{flag:'wx',mode:0o600});
      }
      if (usesStandard(env)) { await standard().prepare({ ...env, ...meta, sshPort: env.sshPort || 23456 }); meta.runtime = 'wsl-standard'; }
      return meta;
    },

    async start(env, { waitMs = 0 } = {}) {
      requireDisk(env);
      if(!usesStandard(env))checkBootArtifacts(env);
      if (!env.sshPort) {
        env.sshPort = await findPortImpl('127.0.0.1');
      }
      if (usesStandard(env)) return standard().start(env);
      const qemuBin = qemuBinaryFor(env.arch, whichImpl, env.kind === 'guided');
      const preference=env.cpuPreference||'auto';
      const selection=validateCpuChoice({backend:'qemu',cpus:env.smp??2,preference,topology:preference==='auto'?undefined:await detectCpuPolicy({runImpl})});
      const argv = buildQemuArgs({
        env,
        qemuBin,
        accel: accelFor(),
        display: env.kind === 'guided'
      });
      const spawnOptions = { spawnDetached, cwd: env.storageDir, visible: env.kind === 'guided', stderrFile: env.serialLog ? `${env.serialLog}.qemu.log` : undefined };
      let { child, earlyExit, startError } = await spawnQemu(argv, spawnOptions);
      if (startError) throw fail('QEMU_START_FAILED', `QEMU 进程无法启动：${startError}`);
      if (earlyExit !== null && accelFor() !== 'tcg') {
        // 硬件加速不可用（常见于嵌套虚拟化/未开启 VT-x）：降级 tcg 重试一次
        ({ child, earlyExit, startError } = await spawnQemu(
          buildQemuArgs({ env, qemuBin, accel: 'tcg', display: env.kind === 'guided' }),
          spawnOptions
        ));
        if (earlyExit !== null) {
          const log = this.readBootLog(env);
          throw fail('QEMU_START_FAILED', `QEMU 无法启动（tcg 降级后仍退出码 ${earlyExit}）${startError || log ? `；${startError || log}` : ''}`);
        }
        env.accel = 'tcg';
      } else if (earlyExit !== null) {
        const log = this.readBootLog(env);
        throw fail('QEMU_START_FAILED', `QEMU 无法启动（退出码 ${earlyExit}）${log ? `；串口日志尾部：${log}` : ''}`);
      }
      const result = { status: 'running', pid: child.pid, sshPort: env.sshPort, accel: env.accel || accelFor() };
      if(preference!=='auto'){
        try{result.cpuPolicy=await applyOwnedCpuPolicy({...env,qemuBinary:qemuBin},child.pid,selection,{runImpl});}
        catch(error){result.cpuPolicyWarning=error.message;result.cpuPolicyApplied=false;}
      }
      if (env.kind === 'cloud' && waitMs > 0) {
        result.sshReady = await waitSsh(env, waitMs);
        if (!result.sshReady) {
          result.note = `SSH 在 ${waitMs}ms 内未就绪（首次开机 cloud-init 仍可能在后台继续装机，稍后重试 exec）`;
        }
      }
      return result;
    },

    readBootLog(env) {
      if (usesStandard(env)) return standard().readBootLog(env);
      const logs = [];
      for (const file of [env.serialLog, env.serialLog ? `${env.serialLog}.qemu.log` : null].filter(Boolean)) {
        try { logs.push(fs.readFileSync(file, 'utf8').slice(-600)); }
        catch { /* 启动失败时串口文件可能尚未生成 */ }
      }
      return logs.join('\n').slice(-1200);
    },

    async ejectInstallationMedia(env) {
      if (env.kind !== 'guided' || !env.isoFile) throw fail('INVALID_ENV', '此环境没有 ISO 安装盘');
      if (usesStandard(env)) return standard().ejectInstallationMedia(env);
      if (await this.isRunning(env)) throw fail('ENV_RUNNING', '请先正常关闭虚拟机，再弹出安装盘');
      return { installationMediaAttached: false, next: '下次启动从系统盘继续；原 ISO 文件保留。' };
    },

    async stop(env) {
      if (usesStandard(env)) return standard().stop(env);
      if (env.kind === 'cloud') {
        // 强制结束 QEMU 会丢失 Guest 页缓存；由客户机完成刷盘和正常关机。
        const shutdown = await this.exec(env, 'sync && poweroff', { timeoutMs: 30_000 });
        if (shutdown.code !== 0 && shutdown.code !== 255) {
          throw fail('GUEST_SHUTDOWN_FAILED', '客户机未能正常关机；保留运行状态，避免强制断电丢失数据');
        }
        const deadline = Date.now() + 60_000;
        do {
          if (!await this.isRunning(env)) return { status: 'stopped' };
          await new Promise((resolve) => setTimeout(resolve, 500));
        } while (Date.now() < deadline);
        throw fail('GUEST_SHUTDOWN_TIMEOUT', '客户机尚未退出；未强制断电，请检查 SSH 和客户机关机状态');
      }
      let pid = env.pid;
      try {
        const text = fs.readFileSync(env.pidFile, 'utf8').trim();
        if (text) pid = Number(text);
      } catch {
        // pidfile 缺失时退回注册表记录的 pid
      }
      if (!pid) throw fail('NOT_RUNNING', '环境未在运行（无 pid）');
      const stopped = await killTree(pid, runImpl);
      if (stopped.code !== 0) throw fail('GUEST_STOP_FAILED', '停止命令失败；保留当前登记状态');
      if (await this.isRunning(env)) throw fail('OUTCOME_UNKNOWN', '进程尚未确认退出；保留当前登记状态');
      return { status: 'stopped' };
    },

    async isRunning(env) {
      if (usesStandard(env)) return standard().isRunning(env);
      let pid = env.pid;
      try {
        pid = Number(fs.readFileSync(env.pidFile, 'utf8').trim()) || env.pid;
      } catch {
        // 退回注册表 pid
      }
      if (!pid) return false;
      if (process.platform === 'win32') {
        const result = await runImpl(['tasklist', '/FI', `PID eq ${pid}`, '/NH'], { timeoutMs: 20_000 });
        if (result.code !== 0 || result.timedOut || result.missing) throw fail('OUTCOME_UNKNOWN', '无法确认 Guest 是否已停止');
        return String(result.stdout).includes(String(pid));
      }
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        if (error.code === 'ESRCH') return false;
        throw fail('OUTCOME_UNKNOWN', '无法确认 Guest 是否已停止');
      }
    },

    async exec(env, command, { timeoutMs = 600_000, input = null, maxOutputBytes = 512 * 1024 } = {}) {
      requireDisk(env);
      if (env.kind !== 'cloud' && !env.sshReady) {
        throw fail('NOT_ATTACHED',
          'guided 环境尚未 attach：先在客户机里安装并启动 OpenSSH server，再调用 attach（见插件 README 的引导式装机一节）');
      }
      if (typeof command !== 'string' || !command.trim()) throw fail('INVALID_COMMAND', 'command 不能为空');
      const result = await runImpl([...sshArgs(env), isWindowsGuest(env) ? windowsCommand(command) : command], {
        timeoutMs: Math.max(timeoutMs, 1000),
        input, maxOutputBytes
      });
      if (result.missing) throw fail('TOOL_MISSING', '找不到 ssh 客户端（Windows 需安装可选功能 OpenSSH 客户端）');
      if (result.timedOut) throw fail('EXEC_TIMEOUT', `命令超时（${timeoutMs}ms）：${command.slice(0, 120)}`);
      return { code: result.code, stdout: result.stdout, stderr: result.stderr };
    },

    async readFile(env, filePath) {
      const command = isWindowsGuest(env) ? `[Console]::Out.Write([IO.File]::ReadAllText(${powershellLiteral(filePath)},[Text.Encoding]::UTF8))` : `cat -- ${quoteGuestPath(filePath)}`;
      const result = await this.exec(env, command, { timeoutMs: 120_000 });
      if (result.code !== 0) throw fail('FILE_READ_FAILED', `读取失败：${filePath}（${result.stderr.trim().slice(0, 200)}）`);
      return result.stdout;
    },

    async writeFile(env, filePath, content) {
      if (isWindowsGuest(env)) {
        requireDisk(env);
        if (!env.sshReady) throw fail('NOT_ATTACHED','Windows 文件写入需要已验证的 SSH 连接');
        if (!/^[A-Za-z]:[\\/]/.test(filePath || '')) throw fail('INVALID_TRANSFER_PATH','Guest 文件必须使用 Windows 完整路径');
        const destination = sftpPath(filePath);
        const client = whichImpl('sftp');
        if (!client) throw fail('TOOL_MISSING','找不到 OpenSSH SFTP 客户端');
        const ssh = sshArgs(env), options = ssh.slice(1,-2);
        options[options.indexOf('-p')] = '-P';
        // SFTP put appends the local basename for a directory destination.
        // Preserve write_file's file-only semantics using the same Guest identity.
        const checked = await this.exec(env,`if([IO.Directory]::Exists(${powershellLiteral(filePath)})){throw 'File destination is a directory'}`,{timeoutMs:30_000});
        if (checked.code!==0) throw fail('FILE_WRITE_FAILED',`写入失败：${filePath}（${String(checked.stderr).trim().slice(0,200)}）`);
        // Windows PowerShell can block on large SSH stdin even with a framed
        // payload. SFTP carries these bytes without involving its console input.
        // This file contains only supplied content, never an arbitrary Host path.
        const directory = fs.mkdtempSync(path.join(os.tmpdir(),'agentos-text-'));
        const staging = path.join(directory,'content.txt');
        try {
          fs.writeFileSync(staging,String(content),{encoding:'utf8',flag:'wx',mode:0o600});
          const result = await runImpl([client,'-b','-',...options,'--',`${env.sshUser}@127.0.0.1`],{
            input:`put ${sftpPath(staging)} ${destination}\n`,timeoutMs:300_000
          });
          if (result.code!==0 || result.timedOut || result.missing) throw fail('FILE_WRITE_FAILED',`写入失败：${filePath}（${String(result.stderr || 'SFTP 传输失败').trim().slice(0,200)}）`);
          return {path:filePath,bytes:Buffer.byteLength(String(content))};
        } finally {
          try { fs.unlinkSync(staging); } catch (error) { if(error.code!=='ENOENT')throw error; }
          fs.rmdirSync(directory);
        }
      }
      const result = await this.exec(
        env,
        `cat > ${quoteGuestPath(filePath)}`,
        { timeoutMs: 300_000, input: String(content) }
      );
      if (result.code !== 0) throw fail('FILE_WRITE_FAILED', `写入失败：${filePath}（${result.stderr.trim().slice(0, 200)}）`);
      return { path: filePath, bytes: Buffer.byteLength(String(content)) };
    },

    async listFiles(env, dirPath = '.') {
      const command = isWindowsGuest(env) ? `@(Get-ChildItem -LiteralPath ${powershellLiteral(dirPath)} -Force | Select-Object Name,FullName,Length,PSIsContainer,LastWriteTimeUtc) | ConvertTo-Json -Depth 3 -Compress` : `ls -la -- ${quoteGuestPath(dirPath)}`;
      const result = await this.exec(env, command, { timeoutMs: 60_000 });
      if (result.code !== 0) throw fail('LIST_FAILED', `列目录失败：${dirPath}（${result.stderr.trim().slice(0, 200)}）`);
      return result.stdout;
    },

    /** 快照走 qemu-img 内部快照（要求停机）。 */
    async snapshot(env, { label = 'snap' } = {}) {
      if (usesStandard(env)) throw fail('SNAPSHOT_UNSUPPORTED', '标准 Windows 11 快照必须同时包含 TPM 与固件状态，当前暂不支持');
      requireDisk(env);
      if (await this.isRunning(env)) throw fail('ENV_RUNNING', '创建快照前必须停止 Guest');
      const safe = String(label).replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 40) || 'snap';
      await runOkImpl([qemuImgBinary(whichImpl), 'snapshot', '-c', safe, env.diskFile], { timeoutMs: 900_000 });
      return { label: safe };
    },

    async restore(env, { label = 'snap' } = {}) {
      if (usesStandard(env)) throw fail('SNAPSHOT_UNSUPPORTED', '标准 Windows 11 恢复必须同时包含 TPM 与固件状态，当前暂不支持');
      requireDisk(env);
      if (await this.isRunning(env)) throw fail('ENV_RUNNING', '恢复快照前必须停止 Guest');
      await runOkImpl([qemuImgBinary(whichImpl), 'snapshot', '-a', label, env.diskFile], { timeoutMs: 900_000 });
      return { restored: label };
    },

    async listSnapshots(env) {
      requireDisk(env);
      const result = await runOkImpl([qemuImgBinary(whichImpl), 'snapshot', '-l', env.diskFile], { timeoutMs: 60_000 });
      return result.stdout;
    },

    /** guided 环境装机完成后登记 SSH 端口与（可选）私钥路径。 */
    async attach(env, { sshPort, keyFile = null, sshUser = null, guestOs = null, knownHostsFile = null } = {}) {
      const port = Number(sshPort);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw fail('INVALID_PORT', `非法 sshPort：${sshPort}`);
      if(isWindowsGuest(env) && guestOs && guestOs!=='windows')throw fail('INVALID_GUEST_OS','Windows 环境不能降级为 Linux 连接');
      if(isWindowsGuest(env) && port!==env.sshPort)throw fail('INVALID_PORT','连接端口必须与该虚拟机实际登记的转发端口一致');
      if (guestOs != null && !['windows','linux'].includes(guestOs)) throw fail('INVALID_GUEST_OS','Guest 系统必须为 windows 或 linux');
      const patch = { sshPort: port, keyFile: keyFile || env.keyFile || null,
        sshUser: sshUser || env.sshUser || (isWindowsGuest(env) ? '' : 'root'),
        guestOs: guestOs || env.guestOs || (isWindowsGuest(env) ? 'windows' : 'linux'),
        knownHostsFile: knownHostsFile || env.knownHostsFile || null };
      const connection = {...env,...patch};
      const result = await runImpl([...sshArgs(connection),isWindowsGuest(connection) ? windowsCommand(WINDOWS_IDENTITY_COMMAND) : 'true'],{timeoutMs:30_000});
      if(result.code!==0 || result.timedOut || result.missing) throw fail('SSH_NOT_READY',`SSH 认证或连接未成功，未登记：${String(result.stderr || '连接失败').trim().slice(0,240)}`);
      const identity = isWindowsGuest(connection) ? parseWindowsIdentity(result.stdout,patch.sshUser) : null;
      return {...patch,sshReady:true,...(identity ? {sshIdentity:identity} : {})};
    },

    async delete(env) {
      const cleanupPrivate=privateWindowsCleanup(registry,env);
      if (env.storageDir) {
        let owned = false;
        try {
          const proof = JSON.parse(fs.readFileSync(path.join(env.storageDir, '.agentos-owned.json'), 'utf8'));
          owned = proof.id === env.id && !fs.lstatSync(env.storageDir).isSymbolicLink();
          for (const file of [env.diskFile, env.seedFile, env.displayDriverIso, cleanupPrivate?null:env.keyFile, env.serialLog, env.pidFile, env.baseImageFile].filter(Boolean)) {
            const relative = path.relative(env.storageDir, file);
            if (relative.startsWith('..') || path.isAbsolute(relative)) owned = false;
          }
          for (const name of ['images', 'disks', 'keys', 'logs']) {
            const dir = path.join(env.storageDir, name);
            if (fs.existsSync(dir) && fs.lstatSync(dir).isSymbolicLink()) owned = false;
          }
        } catch { /* 无归属证明时不触碰文件 */ }
        if (!owned) throw fail('ENV_NOT_OWNED', '安装目录归属不匹配；未停止电脑或删除文件');
      }
      if (await this.isRunning(env)) await this.stop(env);
      if (usesStandard(env)) await standard().cleanup(env);
      for (const file of [env.diskFile, env.seedFile, env.displayDriverIso, env.pidFile, env.serialLog, env.serialLog ? `${env.serialLog}.qemu.log` : null].filter(Boolean)) {
        fs.rmSync(file, { force: true });
      }
      for (const file of (cleanupPrivate?[]:[env.keyFile, env.keyFile ? `${env.keyFile}.pub` : null]).filter(Boolean)) {
        fs.rmSync(file, { force: true });
      }
      if(cleanupPrivate)cleanupPrivate();
      if (env.storageDir) {
        const marker = path.join(env.storageDir, '.agentos-owned.json');
        if (env.baseImageFile && path.dirname(env.baseImageFile) === path.join(env.storageDir, 'images')) fs.rmSync(env.baseImageFile, { force: true });
        for (const name of ['images', 'disks', 'keys', 'logs']) {
          try { fs.rmdirSync(path.join(env.storageDir, name)); } catch { /* 非空目录保留，不删除用户添加的文件 */ }
        }
        // 不递归删除：只有完全空的专属目录才移除，保护用户后来放入的文件。
        if (fs.readdirSync(env.storageDir).every((name) => name === '.agentos-owned.json')) {
          fs.unlinkSync(marker); fs.rmdirSync(env.storageDir);
        }
      }
      return { deleted: true };
    }
  };
}
