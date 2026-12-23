// AgentOS 插件 —— Docker 容器后端（全平台）。
//
// env = 一个常驻容器（`sleep infinity` 保持存活），exec 一律 `-u root`，环境内无限制。
// 安全默认（fail-closed）：
//   - 不挂载任何宿主目录（无 -v/--mount）；
//   - 不加 --privileged / --pid=host / --network=host；
//   - 固定容器名前缀 agentos-，便于识别与清理。
// 快照 = docker commit。
import { fail, run, runOk, which, quoteGuestPath } from '../util.js';
import path from 'node:path';

export const CONTAINER_PREFIX = 'agentos-';

/** 后端工厂统一支持 whichImpl 注入（测试离线替身）。 */
export function dockerBinaryOf(whichImpl = which) {
  const found = whichImpl('docker');
  if (!found) throw fail('TOOL_MISSING', '找不到 docker（未安装或不在 PATH）');
  return found;
}

export function containerNameOf(env) {
  const name = CONTAINER_PREFIX + String(env.id || '').toLowerCase().replace(/[^a-z0-9._-]/g, '-');
  if (name === CONTAINER_PREFIX) throw fail('INVALID_ENV', 'env id 不能为空');
  return name.slice(0, 120);
}

/**
 * 组装 create 的 argv（纯函数，测试锁定其安全默认）：
 * 无 -v、无 --privileged、无 --network=host。
 */
export function buildCreateArgs(containerName, image, { environmentId = null, memoryMb = 2048, pidsLimit = 256, cpus = 2 } = {}) {
  if (!image || typeof image !== 'string' || image.startsWith('-')) throw fail('INVALID_IMAGE', '缺少或非法镜像名');
  const id = environmentId || String(containerName).replace(/^agentos-/, '');
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(id)) throw fail('INVALID_ENV', '非法 AgentOS 容器归属 ID');
  if (!Number.isSafeInteger(memoryMb) || memoryMb < 128 || memoryMb > 32768
    || !Number.isSafeInteger(pidsLimit) || pidsLimit < 16 || pidsLimit > 4096
    || !Number.isFinite(cpus) || cpus < 0.1 || cpus > 16) {
    throw fail('RESOURCE_LIMIT', 'Docker 资源限制不在安全范围内');
  }
  return [
    'run', '-d',
    '--name', containerName,
    `--label=cetamesh.agentos.env=${id}`,
    '--restart', 'no',
    '--pull', 'never',
    '--network=none',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    `--memory=${memoryMb}m`,
    `--cpus=${cpus}`,
    `--pids-limit=${pidsLimit}`,
    image,
    'sleep', 'infinity'
  ];
}

export function createDockerBackend({ whichImpl = which, runImpl = run, runOkImpl = runOk } = {}) {
  const binary = () => dockerBinaryOf(whichImpl);
  function optionsFor(argv, options = {}) {
    const env = { ...(options.env || process.env) };
    const pathKey = Object.keys(env).find((key) => key.toLowerCase() === 'path') || 'PATH';
    env[pathKey] = [path.dirname(argv[0]), env[pathKey]].filter(Boolean).join(path.delimiter);
    return { ...options, env };
  }
  const dockerRun = (argv, options) => runImpl(argv, optionsFor(argv, options));
  const dockerRunOk = (argv, options) => runOkImpl(argv, optionsFor(argv, options));

  async function assertContainer(env, state = null) {
    const name = containerNameOf(env);
    const result = await dockerRun([binary(), 'container', 'inspect', '--format', '{{.State.Status}}', name], { timeoutMs: 30_000 });
    if (result.code !== 0) throw fail('CONTAINER_MISSING', `容器不存在：${name}（可能已被删除）`);
    const status = result.stdout.trim();
    if (state && status !== state) throw fail('CONTAINER_STATE', `容器状态是 ${status}，需要 ${state}`);
    const owner = await dockerRun([binary(), 'container', 'inspect', '--format',
      '{{ index .Config.Labels "cetamesh.agentos.env" }}', name], { timeoutMs: 30_000 });
    if (owner.code !== 0 || owner.stdout.trim() !== String(env.id)) {
      throw fail('ENV_NOT_OWNED', `容器归属验证失败：${name}（不会操作同名非 AgentOS 容器）`);
    }
    return { name, status };
  }

  return {
    id: 'docker',

    /** create：pull 镜像 → run 常驻容器。返回 registry 需要的补充字段。 */
    async create(env, { image, memoryMb = env.memMb || 2048 } = {}) {
      const name = containerNameOf(env);
      if (!image) throw fail('INVALID_IMAGE', 'docker 后端需要 image（如 ubuntu:24.04）');
      await dockerRunOk([binary(), 'pull', image], { timeoutMs: 900_000 });
      await dockerRunOk([binary(), ...buildCreateArgs(name, image, { environmentId: env.id, memoryMb, cpus:env.smp??2 })], { timeoutMs: 120_000 });
      return { containerName: name, image, status: 'running' };
    },

    async start(env) {
      const { name } = await assertContainer(env);
      await dockerRunOk([binary(), 'start', name], { timeoutMs: 120_000 });
      return { status: 'running' };
    },

    async stop(env) {
      const { name } = await assertContainer(env);
      await dockerRunOk([binary(), 'stop', '--time', '20', name], { timeoutMs: 120_000 });
      return { status: 'stopped' };
    },

    async exec(env, command, { timeoutMs = 600_000, input = null } = {}) {
      const { name } = await assertContainer(env);
      if (typeof command !== 'string' || !command.trim()) throw fail('INVALID_COMMAND', 'command 不能为空');
      const result = await dockerRun(
        [binary(), 'exec', '-i', '-u', 'root', name, 'sh', '-c', command],
        { timeoutMs: Math.max(timeoutMs, 1000), input }
      );
      if (result.missing) throw fail('TOOL_MISSING', '找不到 docker');
      if (result.timedOut) throw fail('EXEC_TIMEOUT', `命令超时（${timeoutMs}ms）：${command.slice(0, 120)}`);
      return { code: result.code, stdout: result.stdout, stderr: result.stderr };
    },

    async readFile(env, filePath) {
      const result = await this.exec(env, `cat -- ${quoteGuestPath(filePath)}`, { timeoutMs: 60_000 });
      if (result.code !== 0) throw fail('FILE_READ_FAILED', `读取失败：${filePath}（${result.stderr.trim().slice(0, 200)}）`);
      return result.stdout;
    },

    async writeFile(env, filePath, content) {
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

    async snapshot(env, { label = '' } = {}) {
      const { name } = await assertContainer(env);
      if (label && !/^[A-Za-z0-9_-]{1,40}$/.test(String(label))) {
        throw fail('INVALID_SNAPSHOT_LABEL', 'Docker 快照标签只能是 1～40 位字母、数字、下划线或连字符');
      }
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const tag = `agentos-snap/${env.id}:${stamp}${label ? `-${label}` : ''}`.toLowerCase();
      await dockerRunOk([binary(), 'commit', name, tag], { timeoutMs: 900_000 });
      return { label: label || stamp, image: tag };
    },

    async restore(env, snapshotImage) {
      if (!snapshotImage) throw fail('INVALID_SNAPSHOT', '缺少快照镜像名');
      const { name } = await assertContainer(env);
      await dockerRunOk([binary(), 'rm', '-f', name], { timeoutMs: 60_000 });
      await dockerRunOk([binary(), ...buildCreateArgs(name, snapshotImage, { environmentId: env.id, memoryMb: env.memMb || 2048 })], { timeoutMs: 120_000 });
      return { restored: true, image: snapshotImage };
    },

    async delete(env) {
      const { name } = await assertContainer(env);
      await dockerRunOk([binary(), 'rm', '-f', name], { timeoutMs: 120_000 });
      return { deleted: true };
    },

    async status(env) {
      const { status } = await assertContainer(env);
      return { status };
    }
  };
}
