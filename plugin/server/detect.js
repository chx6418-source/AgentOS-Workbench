// AgentOS 插件 —— 虚拟化后端探测。
//
// 三后端：wsl（Windows 专属）/ docker（全平台）/ qemu（全平台）。
// 探测只读不写：which + --version / --status；缺失时给出去平台安装指引
// （这正是"用户自己装操作系统/后端，但安装要简单"的承诺——指引足够短、可复制）。
import { run, which } from './util.js';
import { createRegistry } from './registry.js';
import { detectAndroidBackend } from './backends/android.js';
import { createIosBackend } from './backends/ios.js';
import { androidEnvironment } from './mobile.js';

const INSTALL_HINTS = {
  wsl: {
    win32: '管理员 PowerShell 执行：wsl --install（或 wsl --install -d <发行版>），完成后可能需要重启。'
  },
  docker: {
    win32: 'winget install Docker.DockerDesktop（或 https://docs.docker.com/desktop/setup/install/windows-install/ ）',
    darwin: 'brew install --cask docker（或 https://docs.docker.com/desktop/setup/install/mac-install/ ），装完启动 Docker Desktop',
    linux: 'curl -fsSL https://get.docker.com | sh（或用发行版包管理器安装 docker.io / docker-engine）'
  },
  qemu: {
    win32: 'winget install SoftwareFreedomConservancy.QEMU（装完把 <安装目录> 加入 PATH），或 https://qemu.weilnetz.de/w64/',
    darwin: 'brew install qemu（Apple Silicon 用 aarch64 镜像、Intel 用 x86_64）',
    linux: 'sudo apt install qemu-system-x86 qemu-utils（Debian/Ubuntu）；sudo dnf install qemu-kvm（Fedora）'
  }
};

function hintFor(backend) {
  const table = INSTALL_HINTS[backend] || {};
  return table[process.platform] || table.win32 || null;
}

async function probeWsl(runImpl) {
  if (process.platform !== 'win32') return { available: false, reason: 'WSL 仅在 Windows 宿主可用' };
  const where = which('wsl.exe') || which('wsl');
  if (!where) return { available: false, reason: 'PATH 上找不到 wsl.exe' };
  const status = await runImpl([where, '--status'], { timeoutMs: 15_000, encoding: 'utf16le' });
  const version = await runImpl([where, '--version'], { timeoutMs: 15_000, encoding: 'utf16le' });
  if (status.missing || (status.code !== 0 && version.code !== 0)) {
    return { available: false, reason: 'WSL 已安装但未启用（可执行 wsl --install 启用，需管理员 + 可能重启）' };
  }
  const text = `${version.stdout}\n${status.stdout}`.trim();
  return { available: true, version: firstLine(version.stdout) || firstLine(status.stdout) || 'wsl', raw: text.slice(0, 400) };
}

async function probeDocker(runImpl) {
  const where = which('docker');
  if (!where) return { available: false, reason: 'PATH 上找不到 docker' };
  const result = await runImpl([where, 'version', '--format', '{{.Server.Version}}'], { timeoutMs: 15_000 });
  if (result.code !== 0) {
    return { available: false, installed: true, reason: `Docker 已安装，请启动 Docker Desktop（${firstLine(result.stderr) || '守护进程未连接'}）` };
  }
  return { available: true, version: firstLine(result.stdout) || 'docker' };
}

async function probeQemu(runImpl) {
  const where = which('qemu-system-x86_64');
  if (!where) {
    const arm = which('qemu-system-aarch64');
    if (arm) return { available: true, version: 'qemu-system-aarch64', arch: 'aarch64', binary: arm };
    return { available: false, reason: 'PATH 上找不到 qemu-system-x86_64 / qemu-system-aarch64' };
  }
  const result = await runImpl([where, '--version'], { timeoutMs: 15_000 });
  if (result.code !== 0) return { available: false, reason: 'qemu-system-x86_64 存在但无法执行' };
  const missing = ['qemu-img', 'ssh', 'ssh-keygen'].filter((name) => !which(name));
  if (missing.length) return { available: false, installed: true, reason: `QEMU 缺少配套工具：${missing.join('、')}，请补齐或重新打开控制台刷新 PATH` };
  return { available: true, version: firstLine(result.stdout) || 'qemu', arch: 'x86_64', binary: where };
}

function firstLine(text) {
  return String(text || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean)[0] || '';
}

/**
 * 探测三后端。runImpl 可注入（测试用）；返回：
 * { wsl: {available, version?, reason?, installHint}, docker: {...}, qemu: {...} }
 */
export async function detectBackends({ runImpl = run, registry = createRegistry({}) } = {}) {
  const [wsl, docker, qemu, android, ios] = await Promise.all([
    probeWsl(runImpl),
    probeDocker(runImpl),
    probeQemu(runImpl),
    detectAndroidBackend({ runImpl, env: androidEnvironment(registry) }),
    createIosBackend({ registry, runImpl }).listDevices().catch((error) => ({ available: false, reason: error.message }))
  ]);
  const result = {};
  for (const [name, probe] of Object.entries({ wsl, docker, qemu, android, ios })) {
    result[name] = {
      ...probe,
      installHint: probe.available ? null : probe.installHint || hintFor(name)
    };
  }
  return result;
}

/** 当前宿主平台上每个后端支持的主角游客机概要（供 agentos_status 说明）。 */
export function hostCapabilities() {
  return {
    platform: process.platform,
    backends: process.platform === 'win32'
      ? ['wsl', 'docker', 'qemu']
      : ['docker', 'qemu'],
    note: process.platform === 'win32'
      ? 'Windows 宿主：Linux 系客户机走 WSL2/Docker/QEMU，Windows 客户机走 QEMU 引导式安装。'
      : 'Linux/macOS 宿主：容器走 Docker，完整系统走 QEMU（Linux 宿主可用 KVM 加速）。'
  };
}
