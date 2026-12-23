// AgentOS 插件 —— WSL2 后端（Windows 宿主）。
//
// env = 一个 WSL 发行版实例（默认 root 执行，环境内无限制）。
// 快照 = wsl --export/--import（tar 文件）。
// 约束：只从注册表/工具层拿到 env 记录；本文件不碰注册表。
// 所有命令 argv 数组，不经 shell 拼接。
import path from 'node:path';

import { fail, run, runOk, which, quoteGuestPath } from '../util.js';

/** 后端工厂统一支持 whichImpl 注入（测试离线替身）。 */
export function wslBinaryOf(whichImpl = which) {
  const found = whichImpl('wsl.exe') || whichImpl('wsl');
  if (!found) throw fail('TOOL_MISSING', '找不到 wsl.exe（WSL 未安装或未启用）');
  return found;
}

function assertWindows(platform = process.platform) {
  if (platform !== 'win32') {
    throw fail('BACKEND_UNSUPPORTED', 'wsl 后端仅在 Windows 宿主可用');
  }
}

/** An installed distro is a user's asset until a dedicated AgentOS provisioner records ownership. */
function assertManagedDistro(env) {
  const distro = String(env?.distro || '');
  if (!distro.startsWith('agentos-') || env?.ownership?.kind !== 'agentos-managed'
    || env.ownership.resourceId !== distro) {
    throw fail('ENV_NOT_OWNED', 'WSL 发行版不是 AgentOS 独立创建的专属环境；禁止执行、停止、恢复或注销用户现有发行版');
  }
}

/** wsl -l -v 输出是 UTF-16LE 风格（偶数字节间夹 \0），先归一化再解析。 */
function normalizeWslOutput(text) {
  return String(text || '').replace(/\0/g, '');
}

export function parseDistroList(stdout) {
  const lines = normalizeWslOutput(stdout).split(/\r?\n/);
  const out = [];
  for (const line of lines.slice(1)) {
    const trimmed = line.trim().replace(/^\*\s*/, '');
    if (!trimmed) continue;
    const name = trimmed.split(/\s{2,}/)[0].trim();
    if (name && !/^NAME$/i.test(name)) out.push(name);
  }
  return out;
}

/** 后端接口：所有函数以 env 记录（registry 行）为入参。registry 由工厂注入。 */
export function createWslBackend({ whichImpl = which, registry = null, runImpl = run, runOkImpl = runOk, platform = process.platform } = {}) {
  async function listInstalled() {
    assertWindows(platform);
    const result = await runImpl([wslBinaryOf(whichImpl), '-l', '-v'], { timeoutMs: 20_000, encoding: 'utf16le' });
    if (result.code !== 0 && /没有已安装|no installed|WSL_E_WSLOPTION_REQUIRED/i.test(`${result.stdout}${result.stderr}`)) {
      return [];
    }
    if (result.code !== 0) {
      throw fail('RUN_FAILED', `wsl -l -v 失败：${normalizeWslOutput(result.stderr || result.stdout).trim().slice(0, 300)}`);
    }
    return parseDistroList(result.stdout);
  }

  return {
    id: 'wsl',

    /** 探测发行版是否已在本机安装（安装引导在 tools 层）。 */
    async ensureReady(env) {
      assertWindows(platform);
      const distros = await listInstalled();
      if (!distros.includes(env.distro)) {
        throw fail('DISTRO_MISSING', `WSL 发行版未安装：${env.distro}（已装：${distros.join('、') || '无'}）`);
      }
    },

    async start(env) {
      assertManagedDistro(env);
      await this.ensureReady(env);
      await runOkImpl([wslBinaryOf(whichImpl), '-d', env.distro, '--', 'true'], { timeoutMs: 60_000 });
      return { status: 'running' };
    },

    async stop(env) {
      assertManagedDistro(env);
      assertWindows(platform);
      await runOkImpl([wslBinaryOf(whichImpl), '--terminate', env.distro], { timeoutMs: 60_000 });
      return { status: 'stopped' };
    },

    /** 一条命令，root，环境内无限制。超时默认 10 分钟。 */
    async exec(env, command, { timeoutMs = 600_000, input = null } = {}) {
      assertManagedDistro(env);
      await this.ensureReady(env);
      if (typeof command !== 'string' || !command.trim()) throw fail('INVALID_COMMAND', 'command 不能为空');
      const result = await runImpl(
        [wslBinaryOf(whichImpl), '-d', env.distro, '-u', 'root', '--', 'bash', '-c', command],
        { timeoutMs: Math.max(timeoutMs, 1000), input }
      );
      if (result.missing) throw fail('TOOL_MISSING', '找不到 wsl.exe');
      if (result.timedOut) throw fail('EXEC_TIMEOUT', `命令超时（${timeoutMs}ms）：${command.slice(0, 120)}`);
      return {
        code: result.code,
        stdout: normalizeWslOutput(result.stdout),
        stderr: normalizeWslOutput(result.stderr)
      };
    },

    async readFile(env, filePath) {
      const result = await this.exec(env, `cat -- ${quoteGuestPath(filePath)}`, { timeoutMs: 60_000 });
      if (result.code !== 0) throw fail('FILE_READ_FAILED', `读取失败：${filePath}（${result.stderr.trim().slice(0, 200)}）`);
      return result.stdout;
    },

    async writeFile(env, filePath, content) {
      // 走 stdin 管道写入，避免内容进入命令行（长度与转义都安全）
      const result = await this.exec(
        env,
        `cat > ${quoteGuestPath(filePath)}`,
        { timeoutMs: 120_000, input: String(content) }
      );
      if (result.code !== 0) throw fail('FILE_WRITE_FAILED', `写入失败：${filePath}（${result.stderr.trim().slice(0, 200)}）`);
      return { path: filePath, bytes: Buffer.byteLength(String(content)) };
    },

    async listFiles(env, dirPath = '.') {
      const result = await this.exec(env, `ls -la -- ${quoteGuestPath(dirPath)}`, { timeoutMs: 60_000 });
      if (result.code !== 0) throw fail('LIST_FAILED', `列目录失败：${dirPath}（${result.stderr.trim().slice(0, 200)}）`);
      return result.stdout;
    },

    /** 快照：export 整个发行版为 tar。恢复用 restore（unregister + import）。 */
    async snapshot(env, { label = '' } = {}) {
      assertManagedDistro(env);
      assertWindows(platform);
      if (!registry || !registry.paths) throw fail('INVALID_ENV', '快照需要 registry 上下文');
      if (label && !/^[A-Za-z0-9_-]{1,40}$/.test(String(label))) {
        throw fail('INVALID_SNAPSHOT_LABEL', 'WSL 快照标签只能是 1～40 位字母、数字、下划线或连字符');
      }
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const file = path.join(registry.paths.disks, `${env.id}-snap-${stamp}${label ? `-${label}` : ''}.tar`);
      await runOkImpl([wslBinaryOf(whichImpl), '--export', env.distro, file], { timeoutMs: 900_000 });
      return { file };
    },

    async restore(env, snapshotFile) {
      assertManagedDistro(env);
      assertWindows(platform);
      if (!snapshotFile) throw fail('INVALID_SNAPSHOT', '缺少快照文件路径');
      if (!registry || !registry.paths) throw fail('INVALID_ENV', '恢复需要 registry 上下文');
      const installLocation = path.join(registry.paths.disks, env.id);
      await runOkImpl([wslBinaryOf(whichImpl), '--unregister', env.distro], { timeoutMs: 120_000 });
      await runOkImpl(
        [wslBinaryOf(whichImpl), '--import', env.distro, installLocation, snapshotFile, '--version', '2'],
        { timeoutMs: 900_000 }
      );
      return { restored: true };
    },

    async delete(env) {
      assertManagedDistro(env);
      assertWindows(platform);
      await runOkImpl([wslBinaryOf(whichImpl), '--unregister', env.distro], { timeoutMs: 120_000 });
      return { deleted: true };
    },

    listInstalled
  };
}
