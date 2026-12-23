// Local Owner console workflows. Never exposed as MCP tools or managed capabilities.
import crypto from 'node:crypto';
import { fail, run, which } from './util.js';
import { detectBackends } from './detect.js';

const BACKENDS = {
  ssh: { title: 'OpenSSH · 虚拟机连接工具', url: 'https://learn.microsoft.com/windows-server/administration/openssh/openssh_install_firstuse' },
  qemu: { title: 'QEMU · 完整虚拟电脑', packageId: 'SoftwareFreedomConservancy.QEMU', url: 'https://www.qemu.org/download/#windows' },
  docker: { title: 'Docker · 轻量开发环境', packageId: 'Docker.DockerDesktop', url: 'https://docs.docker.com/desktop/setup/install/windows-install/' },
  wsl: { title: 'WSL2 · 可信 Linux 开发', url: 'https://learn.microsoft.com/windows/wsl/install' }
};
const copy = (value) => JSON.parse(JSON.stringify(value));

// Only these two fixed feature commands can enter the elevated child. No model/UI
// supplied script, path or argument is interpolated. Windows still asks the Owner via UAC.
function elevatedFeatureArgs(id) {
  const commands = {
    ssh: "$ErrorActionPreference='Stop'; try { Add-WindowsCapability -Online -Name OpenSSH.Client~~~~0.0.1.0 -ErrorAction Stop; exit 0 } catch { exit 1 }",
    wsl: '& "$env:SystemRoot\\System32\\wsl.exe" --install --no-distribution --no-launch; exit $LASTEXITCODE'
  };
  if (!Object.hasOwn(commands, id)) throw fail('INVALID_REQUEST', '未知系统组件');
  const encoded = Buffer.from(commands[id], 'utf16le').toString('base64');
  const script = `$ErrorActionPreference='Stop'; try { $setupProcess = Start-Process -FilePath "$env:SystemRoot\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -ArgumentList @('-NoProfile','-NonInteractive','-EncodedCommand','${encoded}') -Verb RunAs -WindowStyle Hidden -Wait -PassThru; exit $setupProcess.ExitCode } catch { exit 1 }`;
  return ['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', script];
}

export function worker() {
  let job = { status: 'idle', steps: [], progress: 0 };
  let promise = Promise.resolve();
  let cancelled = false;
  return {
    status: () => copy(job), wait: () => promise,
    reconcile(probes) {
      if (job.status !== 'attention') return;
      for (const step of job.steps) {
        if (step.state === 'attention' && probes[step.id]?.available) {
          step.state = 'ready'; step.message = '重新检测通过，环境已就绪';
        }
      }
      if (job.steps.length && job.steps.every((s) => s.state === 'ready')) {
        job.status = 'ready'; job.progress = 1; job.message = '所有组件均已通过当前检测';
      }
    },
    cancel() { cancelled = true; return { ...copy(job), cancelRequested: true }; },
    begin(title, steps, execute) {
      if (job.status === 'running') throw fail('JOB_BUSY', '已有任务正在运行，请等待完成');
      cancelled = false;
      job = { id: crypto.randomUUID(), title, status: 'running', steps, progress: 0, startedAt: new Date().toISOString() };
      promise = (async () => {
        try {
          await execute(job, () => {
            if (cancelled) throw fail('CANCELLED', '已停止后续步骤；当前安装器或已创建资源不会自动删除');
          });
          if (job.status === 'running') job.status = cancelled ? 'cancelled' : 'ready';
        } catch (error) {
          job.status = error.code === 'CANCELLED' ? 'cancelled' : 'error';
          job.code = error.code || 'BACKEND_FAILURE';
          job.message = String(error.message || '操作失败').slice(0, 1500);
          for (const step of job.steps) {
            if (step.state === 'running') { step.state = job.status === 'cancelled' ? 'cancelled' : 'error'; step.message = job.message; }
            else if (step.state === 'queued') { step.state = 'skipped'; step.message = '前序步骤未完成，本步骤未执行'; }
          }
        } finally {
          job.finishedAt = new Date().toISOString();
        }
      })();
      return copy(job);
    }
  };
}

export function createSetupService({ platform = process.platform, detectImpl = () => detectBackends({}), whichImpl = which, runImpl = run } = {}) {
  const jobs = worker();
  let preview = null;
  return {
    ...jobs,
    async plan() {
      const probes = await detectImpl();
      probes.ssh = { available: Boolean(whichImpl('ssh') && whichImpl('ssh-keygen')), reason: 'QEMU 自动安装和终端连接需要 OpenSSH 客户端' };
      jobs.reconcile(probes);
      const winget = platform === 'win32' ? whichImpl('winget') : null;
      preview = { id: crypto.randomUUID(), expiresAt: Date.now() + 600000, platform,
        notice: '将下载并安装所选后端，可能请求管理员权限或需要重启。WSL 不安装发行版；Docker 首次启动需接受许可。不会自动重启或接管已有系统。',
        steps: Object.entries(BACKENDS).map(([id, spec]) => {
          const probe = probes[id] || {};
          const command = id === 'ssh' ? ['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', 'Add-WindowsCapability -Online -Name OpenSSH.Client~~~~0.0.1.0']
            : id === 'wsl' ? [whichImpl('wsl.exe') || 'wsl.exe', '--install', '--no-distribution', '--no-launch']
            : [winget || 'winget', 'install', '--id', spec.packageId, '--exact', '--source', 'winget',
              '--accept-package-agreements', '--accept-source-agreements', '--disable-interactivity'];
          const state = probe.available ? 'ready' : platform !== 'win32' ? 'manual'
            : probe.installed ? 'attention' : !['wsl', 'ssh'].includes(id) && !winget ? 'blocked' : 'install';
          return { id, title: spec.title, state, command, elevation: ['ssh', 'wsl'].includes(id), url: spec.url,
            message: probe.available ? '已就绪，无需重复安装' : state === 'attention' ? (id === 'docker' ? '已安装，请启动 Docker Desktop 并完成首次设置后重新检测' : probe.reason || '已安装，请补齐连接工具后重新检测')
              : state === 'blocked' ? '缺少 Windows 应用安装程序（winget），请先通过 Microsoft Store 安装'
              : state === 'manual' ? '此平台请按官方文档准备后端，再重新检测' : probe.reason || '等待安装' };
        }) };
      return copy(preview);
    },
    start(input) {
      if (!input || Object.keys(input).some((k) => !['planId', 'selected', 'confirm'].includes(k))) throw fail('INVALID_REQUEST', '准备请求无效');
      if (input.confirm !== true) throw fail('APPROVAL_REQUIRED', '请先确认具体安装计划');
      if (!preview || input.planId !== preview.id || preview.expiresAt <= Date.now()) throw fail('PLAN_EXPIRED', '安装计划已失效，请重新检测');
      if (!Array.isArray(input.selected) || !input.selected.length || new Set(input.selected).size !== input.selected.length) throw fail('INVALID_REQUEST', '请选择待安装组件');
      const steps = input.selected.map((id) => {
        const step = preview.steps.find((row) => row.id === id);
        if (!step || step.state !== 'install') throw fail('PREREQUISITE_MISSING', '只能安装计划中可安装的组件');
        return { ...step, state: 'queued' };
      });
      if (jobs.status().status === 'running') throw fail('JOB_BUSY', '已有准备任务正在运行');
      preview = null; // one approval, one attempt; failed installers require a fresh plan
      return jobs.begin('准备运行环境', steps, async (job, check) => {
        for (const [index, step] of job.steps.entries()) {
          check();
          step.state = 'running';
          step.message = '安装进行中；系统可能弹出管理员授权窗口';
          const argv = ['ssh', 'wsl'].includes(step.id) ? elevatedFeatureArgs(step.id) : step.command;
          const result = await runImpl(argv, { timeoutMs: 1200000 });
          if (result.timedOut || result.missing || (result.code !== 0 && result.code !== 3010)) {
            step.state = 'error';
            step.message = result.timedOut ? '安装超时，结果未知；请检查系统安装状态后重新检测'
              : result.missing ? '安装程序不可用，请检查 winget 或管理员权限'
              : `安装未完成（退出码 ${result.code}），请检查网络、管理员权限和安装器提示`;
            throw fail('INSTALL_FAILED', step.message);
          }
          // Re-detect instead of treating exit 0 as backend readiness.
          const probe = step.id === 'ssh' ? { available: Boolean(whichImpl('ssh') && whichImpl('ssh-keygen')) } : (await detectImpl())[step.id];
          step.state = probe?.available ? 'ready' : 'attention';
          step.message = probe?.available ? '安装完成，后端已通过检测'
            : step.id === 'docker' ? '安装已结束，请启动 Docker Desktop 并完成首次设置后重新检测'
            : '安装已结束；可能需重启电脑/控制台或刷新 PATH，重新检测后才能使用';
          job.progress = (index + 1) / job.steps.length;
        }
        if (job.steps.some((s) => s.state !== 'ready')) job.status = 'attention';
      });
    }
  };
}

function toolBody(response) {
  const value = JSON.parse(response.content[0].text);
  if (response.isError) throw fail(value.code || 'BACKEND_FAILURE', value.error || '后端操作失败');
  return value;
}

export function createInstallService({ tools, catalogLoader, canManage, linuxDesktopService = null, windowsInstallService = null, detectImpl = () => detectBackends({}) }) {
  const jobs = worker();
  return {
    ...jobs,
    start(input) {
      if (!input || Object.keys(input).some((k) => !['catalogId', 'desktop', 'windowsAutomatic', 'windowsImageIndex', 'windowsLocale', 'cpus', 'cpuPreference', 'memMb', 'diskGb', 'isoPath', 'imagePath', 'installDir', 'systemImage', 'deviceType', 'runtimeId', 'deviceTypeId', 'confirm'].includes(k))) throw fail('INVALID_REQUEST', '安装参数无效');
      if (input.confirm !== true) throw fail('APPROVAL_REQUIRED', '请确认系统下载和创建');
      if (!canManage()) throw fail('UNMANAGED_ROOT_DISABLED', '请先允许本次控制台管理 Guest');
      const entry = catalogLoader().entries.find((row) => row.id === input.catalogId);
      if (!entry || !['docker', 'qemu', 'android', 'ios'].includes(entry.backend)) throw fail('HOST_NOT_SUPPORTED', '请选择支持的电脑或移动设备类型；现有 WSL 发行版不会被接管');
      if(input.windowsAutomatic!==undefined&&typeof input.windowsAutomatic!=='boolean')throw fail('INVALID_REQUEST','自动安装选项必须为布尔值');
      const automatic=input.windowsAutomatic===true;
      if(automatic&&(entry.backend!=='qemu'||entry.kind!=='guided'||entry.os!=='windows'||!windowsInstallService))throw fail('INVALID_REQUEST','自动安装仅用于新建 Windows 标准虚拟机');
      if(input.windowsImageIndex!==undefined&&(!automatic||!Number.isInteger(input.windowsImageIndex)||input.windowsImageIndex<1||input.windowsImageIndex>100))throw fail('INVALID_REQUEST','Windows 镜像序号必须为 1–100');
      if(input.windowsLocale!==undefined&&(!automatic||!['zh-CN','en-US'].includes(input.windowsLocale)))throw fail('INVALID_REQUEST','请选择 ISO 支持的中文或英文语言');
      if(input.desktop!==undefined&&typeof input.desktop!=='boolean')throw fail('INVALID_REQUEST','桌面选项必须为布尔值');
      if(input.desktop&&(!['qemu-debian-12','qemu-ubuntu-24.04'].includes(entry.id)||entry.backend!=='qemu'||entry.kind!=='cloud'||!linuxDesktopService))throw fail('DESKTOP_UNSUPPORTED','请选择支持图形桌面的 Debian 12 / Ubuntu 24.04 云镜像');
      for (const key of ['installDir', 'imagePath', 'isoPath']) {
        if (input[key] !== undefined && (typeof input[key] !== 'string' || !input[key].trim() || input[key].includes('\0'))) throw fail('INVALID_REQUEST', '安装位置或镜像路径无效');
      }
      if ((!['qemu', 'android'].includes(entry.backend) && input.installDir) || (entry.backend !== 'qemu' && (input.imagePath || input.isoPath))) throw fail('INVALID_REQUEST', '所选后端不支持这些本机路径选项');
      if (entry.kind === 'guided' && input.imagePath) throw fail('INVALID_REQUEST', 'ISO 安装不使用云镜像文件');
      for (const [key, min, max] of [['memMb', 128, 32768], ['diskGb', 1, 2048]]) {
        if (input[key] !== undefined && (!Number.isSafeInteger(input[key]) || input[key] < min || input[key] > max)) throw fail('RESOURCE_LIMIT', '内存或磁盘大小无效');
      }
      if (entry.kind === 'guided' && (typeof input.isoPath !== 'string' || !input.isoPath.trim())) throw fail('ISO_MISSING', '请选择已下载的官方 ISO 文件');
      return jobs.begin('安装系统', ['创建系统磁盘', '启动电脑', '验证系统就绪',...(input.desktop?['安装 Xfce 图形桌面']:[])].map((title) => ({ title, state: 'queued' })), async (job, check) => {
        check();
        if (!(await detectImpl())[entry.backend]?.available) throw fail('PREREQUISITE_MISSING', '后端尚未就绪，请先到环境准备页完成安装');
        if (!canManage()) throw fail('UNMANAGED_ROOT_DISABLED', '本次控制台权限已关闭');
        job.steps[0].state = 'running';
        job.steps[0].message = entry.backend === 'qemu' && entry.kind !== 'guided' ? '从官方源下载并校验系统镜像；首次安装可能需要数分钟' : '准备系统，请稍候';
        const created = toolBody(await tools.call('agentos_env_create', { backend: entry.backend,
          catalogId: entry.id, memMb: input.memMb || (entry.os === 'windows' ? 4096 : 2048), diskGb: input.diskGb || (entry.kind === 'guided' ? 64 : 20),
          ...(input.cpus!==undefined?{cpus:input.cpus}:{}),...(input.cpuPreference!==undefined?{cpuPreference:input.cpuPreference}:{}),
          ...(input.installDir ? { installDir: input.installDir } : {}),
          ...(input.imagePath ? { imagePath: input.imagePath } : {}),
          ...(input.systemImage ? { systemImage: input.systemImage } : {}),
          ...(input.deviceType ? { deviceType: input.deviceType } : {}),
          ...(input.runtimeId ? { runtimeId: input.runtimeId } : {}),
          ...(input.deviceTypeId ? { deviceTypeId: input.deviceTypeId } : {}),
          ...(entry.kind === 'guided' ? { isoPath: input.isoPath } : {}) }));
        if (typeof created.env?.id !== 'string' || !created.env.id) throw fail('OUTCOME_UNKNOWN', '后端未返回真实环境 ID，请人工对账');
        job.environmentId = created.env.id;
        if(automatic){
          check();job.steps[0].message='正在生成本机加密凭据和专用自动安装光盘';
          await windowsInstallService.prepare(created.env,{imageIndex:input.windowsImageIndex??1,locale:input.windowsLocale??'zh-CN'});
        }
        job.steps[0].state = 'ready'; job.steps[0].message = '系统磁盘已创建'; job.progress = 0.33;
        check();
        if (!canManage()) throw fail('UNMANAGED_ROOT_DISABLED', '权限已关闭，系统已创建但尚未启动');
        job.steps[1].state = 'running';
        const started = toolBody(await tools.call('agentos_env_start', { id: job.environmentId,
          waitMs: entry.backend === 'android' ? 180000 : entry.backend === 'qemu' && entry.kind !== 'guided' ? 600000 : 0 }));
        if(started.result?.cpuPolicyWarning)throw fail('CPU_POLICY_APPLY_FAILED','电脑已启动，但所选 CPU 核型偏好未生效：'+started.result.cpuPolicyWarning);
        job.steps[1].state = 'ready'; job.steps[1].message = '电脑已启动'; job.progress = 0.66;
        check();
        if(automatic){
          job.steps[2].state='running';
          const result=await windowsInstallService.finish(windowsInstallService.environment(job.environmentId),{check,onProgress:message=>{job.steps[2].message=message;}});
          check();job.steps[2].state='ready';job.progress=1;job.message=result.message;return;
        }
        if (entry.backend === 'ios') {
          job.steps[2].state = 'ready'; job.progress = 1; job.message = '远程 iOS Simulator 已启动，可查看截图和安装 Simulator 应用'; return;
        }
        if (entry.backend === 'android' && started.result?.adbReady !== true) {
          job.status = 'attention'; job.steps[2].state = 'attention'; job.message = 'Android 模拟器进程已启动，系统或 ADB 仍未就绪，请稍后查看'; return;
        }
        if (entry.kind === 'guided' || (entry.backend === 'qemu' && started.result?.sshReady !== true)) {
          job.status = 'attention'; job.steps[2].state = 'attention';
          job.message = entry.kind === 'guided' ? (created.env.windowsDisplayProfile ? '高清显示驱动盘已自动准备；请完成 Windows 安装，安装程序会预装显示驱动。远程命令另需启用 Guest OpenSSH。' : '已打开虚拟机安装窗口，请完成系统安装；随后启用 Guest OpenSSH 并连接')
            : '虚拟机已启动，系统仍在初始化；稍后从我的电脑查看状态和日志';
          return;
        }
        if (!canManage()) throw fail('UNMANAGED_ROOT_DISABLED', '权限已关闭，已停止后续验证');
        job.steps[2].state = 'running';
        const verified = toolBody(await tools.call('agentos_exec', { id: job.environmentId, command: 'true', timeoutMs: 10000 }));
        if (verified.code !== 0) throw fail('GUEST_NOT_READY', '系统未通过连接检查，请查看启动日志');
        job.steps[2].state = 'ready'; job.progress = 1;
        job.message = '系统已就绪，可以打开命令终端或交给 Agent 使用';
        if(input.desktop){
          check();job.progress=0.75;job.steps[3].state='running';
          const result=await linuxDesktopService.prepare({id:job.environmentId},message=>{job.steps[3].message=message;});
          check();job.steps[3].state='ready';job.progress=1;job.message=result.message;
        }
      });
    },
    resume(input){
      if(!canManage()||input?.confirm!==true)throw fail('APPROVAL_REQUIRED','请允许继续自动配置');
      if(!windowsInstallService||Object.keys(input).some(k=>!['id','confirm'].includes(k))||typeof input.id!=='string')throw fail('INVALID_REQUEST','继续安装参数无效');
      const env=windowsInstallService.environment(input.id);
      if(env.managedOwner||env.windowsInstall?.profile!=='windows-unattended-v1'||env.windowsInstall.state==='ready')throw fail('INVALID_ENV','这台电脑没有待完成的自动安装');
      return jobs.begin('继续 Windows 自动配置',[{title:'启动并连接现有系统盘',state:'queued'},{title:'验证普通账户与高清桌面',state:'queued'}],async(job,check)=>{
        job.environmentId=env.id;check();job.steps[0].state='running';
        toolBody(await tools.call('agentos_env_start',{id:env.id,waitMs:0}));check();job.steps[0].state='ready';job.progress=.5;job.steps[1].state='running';
        const result=await windowsInstallService.finish(windowsInstallService.environment(env.id),{check,onProgress:message=>{job.steps[1].message=message;}});
        check();job.steps[1].state='ready';job.progress=1;job.message=result.message;
      });
    }
  };
}
