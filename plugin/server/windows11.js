// Standard Windows 11 hardware runs on POSIX QEMU: Windows QEMU has no TPM emulator.
// Dedicated WSL host only; no model-supplied distro, command, firmware or host path.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { fail, run, which, readJsonFile, writeJsonAtomic, downloadToFile, findFreePort } from './util.js';
import {createDesktopViewer} from './desktop-viewer.js';
import { validateInstallParent } from './storage.js';
import {WINDOWS_DISPLAY_PROFILE,verifyWindowsDisplayMedia} from './windows-display.js';
import {WINDOWS_INSTALL_PROFILE,verifyWindowsInstallMedia} from './windows-install.js';

const RUNNER = fileURLToPath(new URL('./windows11-runner.py', import.meta.url));
const ROOTFS = 'https://cloud-images.ubuntu.com/wsl/releases/24.04/current/ubuntu-noble-wsl-amd64-24.04lts.rootfs.tar.gz';
export function windowsPathToWsl(value) {
  const match = /^([a-z]):[\\/](.*)$/i.exec(String(value));
  if (!match || String(value).includes('\0')) throw fail('INVALID_PATH', '标准主机需要本地磁盘上的完整路径');
  return `/mnt/${match[1].toLowerCase()}/${match[2].replaceAll('\\', '/')}`;
}

export function buildWindows11Args({ id, diskFile, isoFile, driverIsoFile = null, installationMediaAttached = true, networkMode = 'isolated', metaDir, sshPort, memMb = 6144, smp = 2, accel = 'tcg', displayMode = 'tigervnc', graphics = 'std', uuid = null }) {
  if (!/^[a-z0-9][a-z0-9._-]{1,63}$/.test(id) || !Number.isInteger(sshPort) || sshPort < 1 || sshPort > 65535) throw fail('INVALID_ENV', '标准虚拟机 ID 或端口无效');
  if (!Number.isInteger(memMb) || memMb < 4096 || memMb > 32768) throw fail('RESOURCE_LIMIT', 'Windows 11 需要至少 4096 MB 内存');
  if (!Number.isInteger(smp) || smp < 2 || smp > 16) throw fail('RESOURCE_LIMIT', 'Windows 11 CPU 数量必须为 2–16 核');
  if (!['isolated', 'internet'].includes(networkMode)) throw fail('INVALID_NETWORK_MODE', '请选择隔离网络或 NAT 联网');
  if (!['tigervnc','gtk'].includes(displayMode)) throw fail('INVALID_DISPLAY','显示模式无效');
  if (!['std','qxl'].includes(graphics)) throw fail('INVALID_DISPLAY','虚拟显卡配置无效');
  if(uuid!==null&&!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(uuid))throw fail('INVALID_ENV','虚拟机身份无效');
  const escaped = (value) => String(value).replaceAll(',', ',,');
  const socketDir = `/run/agentos-host/${id}`;
  return ['qemu-system-x86_64', '-name', `AgentOS-Windows11-${id}`,
    ...(uuid?['-uuid',uuid]:[]),
    // Windows can use KVM's Hyper-V clock/APIC interfaces instead of emulated timers.
    '-machine', 'q35,smm=on', '-accel', accel === 'kvm' ? 'kvm' : 'tcg,thread=multi', '-cpu', accel === 'kvm' ? 'host,hv-relaxed,hv-vapic,hv-spinlocks=0x1fff,hv-time' : 'max',
    '-m', String(memMb), '-smp', `${smp},sockets=1,cores=${smp},threads=1`,
    '-drive', 'if=pflash,format=raw,unit=0,readonly=on,file=/usr/share/OVMF/OVMF_CODE_4M.secboot.fd',
    '-drive', `if=pflash,format=raw,unit=1,file=${escaped(metaDir)}/OVMF_VARS.fd`,
    '-global', 'driver=cfi.pflash01,property=secure,value=on',
    '-chardev', `socket,id=chrtpm,path=${socketDir}/swtpm.sock`, '-tpmdev', 'emulator,id=tpm0,chardev=chrtpm', '-device', 'tpm-tis,tpmdev=tpm0',
    '-drive', `file=${escaped(diskFile)},format=qcow2,if=none,id=osdisk`, '-device', 'ide-hd,drive=osdisk,bus=ide.0,bootindex=1',
    ...(isoFile && installationMediaAttached ? ['-drive', `file=${escaped(isoFile)},media=cdrom,readonly=on,if=none,id=installiso`, '-device', 'ide-cd,drive=installiso,bus=ide.1,bootindex=2'] : []),
    ...(isoFile && installationMediaAttached && driverIsoFile ? ['-drive',`file=${escaped(driverIsoFile)},format=raw,media=cdrom,readonly=on,if=none,id=displaydrivers`,'-device','ide-cd,drive=displaydrivers,bus=ide.2'] : []),
    '-nic', `user,id=agentos-net0,restrict=${networkMode === 'internet' ? 'off' : 'on'},ipv6=off,model=e1000e,hostfwd=tcp:127.0.0.1:${sshPort}-:22`,
    '-device', 'qemu-xhci,id=agentos-usb', '-device', 'usb-tablet,bus=agentos-usb.0',
    '-display', displayMode === 'gtk' ? 'gtk,gl=off,grab-on-hover=off' : 'none',
    '-vga', graphics === 'qxl' ? 'none' : 'std',
    ...(graphics === 'qxl' ? ['-device','qxl-vga,id=agentos-display,vgamem_mb=32,xres=1920,yres=1080'] : []),
    '-qmp', `unix:${socketDir}/qmp.sock,server=on,wait=off`, '-serial', `file:${metaDir}/serial.log`];
}

export function createWindows11Runtime({ registry, runImpl = run, whichImpl = which, displayImpl = createDesktopViewer(), canOpenDisplay = () => true } = {}) {
  const bindingFile = path.join(registry.home, 'windows11-host.json');
  function binding(required = true) {
    let value;
    try { value = readJsonFile(bindingFile); } catch (error) { if (error.code !== 'NOT_FOUND') throw error; }
    if (!value || !/^agentos-qemu-host-[a-z0-9-]{4,40}$/.test(value.distro || '') || !/^[a-f0-9]{64}$/.test(value.ownerToken || '')) {
      if (!required) return null;
      throw fail('WINDOWS11_HOST_REQUIRED', 'Windows 11 需要标准主机（UEFI Secure Boot + TPM 2.0），请先准备 Windows 11 运行环境');
    }
    return value;
  }
  function meta(env) { return path.join(env.storageDir || path.join(registry.home, 'disks', env.id), 'windows11-standard'); }
  async function invoke(action, env = null, extra = {}, explicitBinding = null) {
    const host = explicitBinding || binding();
    const wsl = whichImpl('wsl.exe') || whichImpl('wsl');
    if (!wsl) throw fail('WINDOWS11_HOST_REQUIRED', 'Windows 11 标准主机需要 WSL2');
    let vm = null;
    if (env) {
      vm = { id: env.id, diskFile: windowsPathToWsl(env.diskFile), isoFile: ['start', 'prepare', 'activate-installation'].includes(action) && env.isoFile && env.installationMediaAttached !== false ? windowsPathToWsl(env.isoFile) : null,
        metaDir: windowsPathToWsl(meta(env)), networkMode: env.networkMode || 'isolated', memMb: env.memMb || 6144, smp: env.smp ?? 2, sshPort: env.sshPort, displayMode: env.displayMode || 'tigervnc', graphics: env.graphics || 'std', uuid:env.vmUuid||null };
      if (action === 'start' || action === 'activate-installation') {
        if(env.windowsInstall?.profile===WINDOWS_INSTALL_PROFILE&&vm.isoFile){
          vm.driverIsoFile=windowsPathToWsl(verifyWindowsInstallMedia(registry,env));vm.automaticInstall=env.windowsInstall.state!=='ready';
          vm.blankDiskSha256=env.windowsInstall.blankDiskSha256;
        }else if(env.windowsDisplayProfile===WINDOWS_DISPLAY_PROFILE && vm.isoFile){
          const driverFile=path.join(path.dirname(env.diskFile),`${env.id}-display.iso`);
          if(env.displayDriverIso && path.resolve(env.displayDriverIso)!==path.resolve(driverFile))throw fail('DISPLAY_MEDIA_INVALID','自动显示驱动盘的位置与这台电脑不匹配');
          validateInstallParent(path.dirname(driverFile));
          verifyWindowsDisplayMedia(driverFile);vm.driverIsoFile=windowsPathToWsl(driverFile);
        }
        if(vm.displayMode === 'tigervnc')vm.consolePort=await findFreePort('127.0.0.1');
        vm.argv = buildWindows11Args(vm);
        vm.kvmArgv = buildWindows11Args({ ...vm, accel: 'kvm' });
      }
    }
    const result = await runImpl([wsl, '-d', host.distro, '--user', 'root', '--exec', 'python3', windowsPathToWsl(RUNNER), action], {
      input: JSON.stringify({ ownerToken: host.ownerToken, vm, ...extra }), timeoutMs: action === 'capture-delete-many' ? 900_000 : action === 'stop' ? 70_000 : 45_000, maxOutputBytes:action==='desktop-screenshot'?8*1024*1024:512*1024
    });
    let body;
    try { body = JSON.parse(result.stdout.trim()); }
    catch { throw fail('WINDOWS11_HOST_FAILURE', `标准主机未返回有效结果（${String(result.stderr || result.stdout).replace(/\0/g, '').slice(-300)}）`); }
    if (result.code !== 0 || !body.ok) throw fail(body.code || 'WINDOWS11_HOST_FAILURE', body.error || '标准主机执行失败');
    return body.result;
  }
  return {
    bindingFile, binding, meta,
    async initializeOwnedHost({ distro, location }) {
      if (!/^agentos-qemu-host-[a-z0-9-]{4,40}$/.test(distro || '')) throw fail('INVALID_REQUEST', '专属发行版名称无效');
      if (binding(false)) throw fail('HOST_ALREADY_CONFIGURED', '已有专属主机，不会接管另一发行版');
      const host = { version: 1, distro, location, ownerToken: crypto.randomBytes(32).toString('hex'), createdAt: new Date().toISOString() };
      const result = await invoke('initialize', null, {}, host);
      writeJsonAtomic(bindingFile, host); return result;
    },
    async probe() {
      if (!binding(false)) return { available: false, reason: '尚未配置 Windows 11 标准主机' };
      try { return await invoke('probe'); } catch (error) { return { available: false, reason: error.message, code: error.code }; }
    },
    async prepare(env) { return invoke('prepare', env); },
    async start(env) {
      binding(); // Fail before viewer checks when no dedicated host is configured.
      const autoOpen=env.kind==='guided'&&!env.managedOwner&&env.displayMode!=='gtk';
      if(autoOpen)displayImpl.check();
      const result = await invoke('start', env);
      env.runtime = 'wsl-standard'; env.pid = result.pid; env.accel = result.accel;
      let desktop={};
      if(autoOpen && result.display==='tigervnc') {
        try {desktop=await this.openDisplay(env);}
        catch(error){desktop={displayWarning:error.message,displayErrorCode:error.code};}
      }
      return { ...result, ...desktop, runtime: 'wsl-standard' };
    },
    async openDisplay(env) {
      if(env.managedOwner)throw fail('INVALID_ENV','托管环境不能通过独立 Owner 控制台打开桌面');
      if(!canOpenDisplay(env))throw fail('APPROVAL_REQUIRED','控制台管理权限已关闭');
      displayImpl.check();
      const connection=await invoke('console',env);
      return displayImpl.open(connection,{authorize:()=>canOpenDisplay(env)});
    },
    async stop(env) { return invoke('stop', env); },
    async isRunning(env) { if (!binding(false) && env.runtime !== 'wsl-standard') return false; return (await invoke('status', env)).running; },
    async inspect(env) { return invoke('inspect', env); },
    async networkStatus(env) { return invoke('network-status',env); },
    async captureStart(env,options) { return invoke('capture-start',env,{input:options}); },
    async captureStop(env,captureId) { return invoke('capture-stop',env,{input:{captureId}}); },
    async captureList(env) { return invoke('capture-list',env); },
    async captureDelete(env,captureId,confirm) { return invoke('capture-delete',env,{input:{captureId,confirm}}); },
    async captureDeleteMany(env,captureIds,confirm) { return invoke('capture-delete-many',env,{input:{captureIds,confirm}}); },
    async screenshot(env){return invoke('desktop-screenshot',env);},
    async activateInstallationBoot(env){return invoke('activate-installation',env);},
    async desktopInput(env,input){return invoke('desktop-input',env,{input});},
    async ejectInstallationMedia(env) { return invoke('eject-installation-media', env); },
    async cleanup(env) { return invoke('cleanup', env); },
    readBootLog(env) {
      const logs = [];
      for (const name of ['serial.log', 'qemu.log', 'swtpm.log']) {
        try { logs.push(fs.readFileSync(path.join(meta(env), name), 'utf8').slice(-700)); } catch { /* 尚无日志 */ }
      }
      return logs.join('\n').slice(-1800);
    }
  };
}

export function createWindows11HostService({ registry, canManage = () => false, runImpl = run, whichImpl = which, displayImpl = createDesktopViewer() } = {}) {
  const runtime = createWindows11Runtime({ registry, runImpl, whichImpl, displayImpl });
  let job = { status: 'idle', steps: [], progress: 0 }; let work = Promise.resolve();
  return {
    runtime, status: () => structuredClone(job), wait: () => work, probe: () => runtime.probe(),
    async openDisplay(input) {
      if(!canManage())throw fail('APPROVAL_REQUIRED','请先允许本次控制台管理 Guest');
      if(!input||Object.keys(input).some(key=>key!=='id')||typeof input.id!=='string')throw fail('INVALID_REQUEST','桌面请求参数无效');
      const env=registry.get(input.id);
      if(env.managedOwner||env.backend!=='qemu'||env.kind!=='guided'||(env.runtime!=='wsl-standard'&&env.image!=='qemu-windows-11-eval'))throw fail('INVALID_ENV','仅支持独立 Owner 的 Windows 11 标准虚拟机');
      return createWindows11Runtime({registry,runImpl,whichImpl,displayImpl,canOpenDisplay:canManage}).openDisplay(env);
    },
    async setNetwork(input) {
      if (!canManage() || input?.confirm !== true) throw fail('APPROVAL_REQUIRED', '请确认修改此虚拟机的网络模式');
      if (Object.keys(input).some(key => !['id', 'mode', 'confirm'].includes(key)) || !['isolated', 'internet'].includes(input.mode)) throw fail('INVALID_REQUEST', '网络模式参数无效');
      const env = registry.get(input.id);
      if (env.managedOwner || env.backend !== 'qemu' || env.kind !== 'guided' || (env.runtime !== 'wsl-standard' && env.image !== 'qemu-windows-11-eval')) throw fail('INVALID_ENV', '仅支持独立 Owner 的 Windows 11 标准虚拟机');
      if (await runtime.isRunning(env)) throw fail('ENV_RUNNING', '请先正常停止这台电脑，再切换网络模式并启动');
      if (!canManage()) throw fail('APPROVAL_REQUIRED', '管理权限已关闭');
      await registry.update(env.id, { networkMode: input.mode });
      return { id: env.id, networkMode: input.mode, next: '网络模式已保存，启动这台电脑后生效' };
    },
    start(input) {
      if (!canManage() || input?.confirm !== true) throw fail('APPROVAL_REQUIRED', '请确认准备 Windows 11 标准环境');
      if (job.status === 'running') throw fail('JOB_BUSY', '标准主机正在准备');
      const parent = validateInstallParent(input.installDir);
      const hostParent = validateInstallParent(path.join(parent, '.agentos-standard-host'));
      const distro = `agentos-qemu-host-${crypto.createHash('sha256').update(registry.home).digest('hex').slice(0, 10)}`;
      job = { title: '准备 Windows 11 标准环境', status: 'running', progress: 0, steps: ['创建专属 WSL 主机', '安装 TPM 与 UEFI 组件', '验证标准环境'].map((title) => ({ title, state: 'queued' })) };
      work = (async () => {
        try {
          const checkPermission = () => { if (!canManage()) throw fail('APPROVAL_REQUIRED', '控制台权限已关闭，后续标准主机安装步骤已停止'); };
          const existing = runtime.binding(false);
          if (!existing) {
            job.steps[0].state = 'running'; job.steps[0].message = '下载并校验 Ubuntu 官方主机镜像';
            fs.mkdirSync(hostParent, { recursive: true });
            const archive = path.join(hostParent, 'ubuntu-noble-wsl-amd64-24.04lts.rootfs.tar.gz');
            await downloadToFile(ROOTFS, archive, { checksumUrl: 'https://cloud-images.ubuntu.com/wsl/releases/24.04/current/SHA256SUMS' });
            checkPermission();
            const wsl = whichImpl('wsl.exe') || 'wsl.exe';
            const listing = await runImpl([wsl, '-l', '-q'], { encoding: 'utf16le', timeoutMs: 20_000 });
            if (String(listing.stdout).replace(/\0/g, '').split(/\r?\n/).some((name) => name.trim() === distro)) throw fail('ENV_NOT_OWNED', '同名 WSL 主机已存在但无本地归属记录，不会接管');
            const imported = await runImpl([wsl, '--import', distro, path.join(hostParent, 'distro'), archive, '--version', '2'], { encoding: 'utf16le', timeoutMs: 900_000 });
            if (imported.code !== 0) throw fail('HOST_INSTALL_FAILED', '专属 WSL 主机导入失败');
            await runtime.initializeOwnedHost({ distro, location: hostParent });
          }
          job.steps[0].state = 'ready'; job.progress = 0.33;
          const host = runtime.binding(); const wsl = whichImpl('wsl.exe') || 'wsl.exe';
          job.steps[1].state = 'running'; job.steps[1].message = '安装 Ubuntu 官方 QEMU、OVMF、swtpm';
          for (const args of [['update'], ['install', '-y', '--no-install-recommends', 'qemu-system-x86', 'qemu-system-gui', 'qemu-system-modules-spice', 'qemu-utils', 'ovmf', 'swtpm', 'swtpm-tools', 'python3']]) {
            checkPermission();
            const result = await runImpl([wsl, '-d', host.distro, '--user', 'root', '--exec', 'env', 'DEBIAN_FRONTEND=noninteractive', 'apt-get', ...args], { timeoutMs: 1200_000 });
            if (result.code !== 0) throw fail('HOST_INSTALL_FAILED', '标准主机组件安装未完成，请检查网络后重试');
          }
          job.steps[1].state = 'ready'; job.progress = 0.66; job.steps[2].state = 'running';
          const result = await runtime.probe(); if (!result.available) throw fail('HOST_NOT_READY', result.reason || '标准主机未就绪');
          job.steps[2].state = 'ready'; job.progress = 1; job.status = 'ready';
        } catch (error) {
          job.status = 'error'; job.message = error.message;
          for (const step of job.steps) { if (step.state === 'running') step.state = 'error'; else if (step.state === 'queued') step.state = 'skipped'; }
        }
      })();
      return structuredClone(job);
    }
  };
}
