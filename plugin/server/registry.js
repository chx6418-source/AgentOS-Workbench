// AgentOS 插件 —— 环境注册表。
//
// 记录每个 AgentOS 环境（env）：id / backend / 镜像 / 状态 / 快照。
// 并发模型：多个 agent 软件（DSH、Claude Desktop、Codex CLI…）可能同时各自拉起
// server 进程 —— 所有"读-改-写"变更必须经 withLock 串行化；读取无锁。
// 持久化：writeJsonAtomic 原子替换；损坏时 fail-closed 抛 REGISTRY_CORRUPT，
// 绝不静默清空（对齐本仓库存储哲学）。
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { fail, readJsonFile, withLock, writeJsonAtomic } from './util.js';

const ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/;

/** 数据根：默认 ~/.agentos，可用 AGENTOS_HOME 覆盖（多实例隔离测试也用它）。 */
export function resolveDataHome(explicit = null) {
  const home = explicit
    || process.env.AGENTOS_HOME
    || path.join(os.homedir(), '.agentos');
  return path.resolve(home);
}

function makeEnvId(base) {
  const slug = String(base || 'env')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'env';
  return `${slug}-${crypto.randomBytes(3).toString('hex')}`;
}

export function createRegistry({ home = null, now = () => new Date().toISOString() } = {}) {
  const dataHome = resolveDataHome(home);
  const registryFile = path.join(dataHome, 'registry.json');
  const lockFile = path.join(dataHome, 'registry.lock');

  function ensureDirs() {
    fs.mkdirSync(dataHome, { recursive: true, mode: 0o700 });
    for (const name of ['images', 'disks', 'logs']) {
      fs.mkdirSync(path.join(dataHome, name), { recursive: true, mode: 0o700 });
    }
  }

  function load() {
    try {
      const parsed = readJsonFile(registryFile);
      if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.environments)) {
        throw fail('REGISTRY_CORRUPT', `注册表结构非法：${registryFile}（缺 environments 数组）`);
      }
      return parsed;
    } catch (error) {
      if (error && error.code === 'NOT_FOUND') {
        return { version: 1, environments: [], operations: [] };
      }
      if (error && error.code === 'CORRUPT') {
        // Storage 层错误码 → Domain 错误码（对齐本仓库存储哲学）
        throw fail('REGISTRY_CORRUPT', `注册表损坏：${registryFile}（${error.message}）`);
      }
      throw error;
    }
  }

  function assertEnv(record) {
    if (!record || typeof record !== 'object') throw fail('INVALID_ENV', 'env 记录必须是对象');
    if (record.id !== undefined && !ID_RE.test(String(record.id))) {
      throw fail('INVALID_ENV', `非法 env id：${record.id}`);
    }
    if (!['wsl', 'docker', 'qemu', 'android', 'ios'].includes(record.backend)) {
      throw fail('INVALID_ENV', `非法 backend：${record.backend}`);
    }
    return record;
  }

  return {
    home: dataHome,
    registryFile,
    paths: {
      images: path.join(dataHome, 'images'),
      disks: path.join(dataHome, 'disks'),
      logs: path.join(dataHome, 'logs')
    },

    /** 初始化目录结构（server 启动 / create 前调用）。 */
    init() {
      ensureDirs();
      const state = load();
      if (!fs.existsSync(registryFile)) writeJsonAtomic(registryFile, state);
      return state;
    },

    list() {
      return load().environments.slice();
    },

    get(id) {
      const found = load().environments.find((env) => env.id === id);
      if (!found) throw fail('ENV_NOT_FOUND', `环境不存在：${id}`);
      return found;
    },

    /** 仅记录操作标识与状态，不在 journal 中存放输入、密钥或 Guest 输出。 */
    getOperation(operationId) {
      return (load().operations || []).find((row) => row.operationId === operationId) || null;
    },

    async beginOperation({ operationId, capability, namespace, scopeId }) {
      await withLock(lockFile, () => {
        const state = load();
        state.operations ||= [];
        if (state.operations.some((row) => row.operationId === operationId)) {
          throw fail('OUTCOME_UNKNOWN', '该 operationId 已登记；不能自动重放可能有副作用的操作');
        }
        state.operations.push({ operationId, capability, namespace, scopeId, status: 'IN_PROGRESS', createdAt: now() });
        writeJsonAtomic(registryFile, state);
      });
    },

    async finishOperation(operationId, status) {
      await withLock(lockFile, () => {
        const state = load();
        const row = (state.operations || []).find((item) => item.operationId === operationId);
        if (!row) throw fail('OUTCOME_UNKNOWN', '未知 operationId，不允许推断执行结果');
        row.status = status;
        row.updatedAt = now();
        writeJsonAtomic(registryFile, state);
      });
    },

    /** 创建记录。id 冲突在锁内重读后判定，避免并发双写同 id。 */
    async create(input) {
      ensureDirs();
      const source = input && typeof input === 'object' ? input : {};
      const record = assertEnv({
        ...source,
        id: ID_RE.test(String(source.id || '')) ? source.id : makeEnvId(source.image || 'env'),
        createdAt: now(),
        updatedAt: now(),
        status: source.status || 'new'
      });
      await withLock(lockFile, () => {
        const state = load();
        if (state.environments.some((env) => env.id === record.id)) {
          throw fail('ENV_EXISTS', `环境 id 已存在：${record.id}`);
        }
        state.environments.push(record);
        writeJsonAtomic(registryFile, state);
      });
      return record;
    },

    async update(id, patch) {
      let updated = null;
      await withLock(lockFile, () => {
        const state = load();
        const env = state.environments.find((item) => item.id === id);
        if (!env) throw fail('ENV_NOT_FOUND', `环境不存在：${id}`);
        Object.assign(env, patch, { id: env.id, createdAt: env.createdAt, updatedAt: now() });
        assertEnv(env);
        writeJsonAtomic(registryFile, state);
        updated = { ...env };
      });
      return updated;
    },

    async remove(id) {
      let removed = null;
      await withLock(lockFile, () => {
        const state = load();
        const index = state.environments.findIndex((item) => item.id === id);
        if (index < 0) throw fail('ENV_NOT_FOUND', `环境不存在：${id}`);
        removed = state.environments.splice(index, 1)[0];
        writeJsonAtomic(registryFile, state);
      });
      return removed;
    }
  };
}
