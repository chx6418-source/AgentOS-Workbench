// CetaMesh 专用 System Host：只有可信 Core 适配器可签发权限；不是通用 MCP。
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fail } from '../util.js';
import { validateManagedSchema, validateManagedLimits } from './schema.mjs';

export const MANAGED_PROTOCOL = 'cetamesh.agentos.managed.v1';
const MAX_REQUEST_BYTES = 256 * 1024;
const DEFAULT_OUTPUT_BYTES = 16 * 1024;
const HARD_OUTPUT_BYTES = 64 * 1024;
const EFFECTS = new Set([
  'agentos.env.create', 'agentos.env.start', 'agentos.env.stop', 'agentos.env.delete',
  'agentos.exec', 'agentos.file.write', 'agentos.snapshot.create',
  'agentos.snapshot.restore', 'agentos.env.attach'
]);
const SEPARATE_APPROVAL = new Set(['agentos.env.delete', 'agentos.snapshot.restore']);
const OPS = new Map([
  ['agentos.backend.list', 'agentos_backend_list'], ['agentos.env.list', null],
  ['agentos.env.status', null], ['agentos.env.create', 'agentos_env_create'],
  ['agentos.env.start', 'agentos_env_start'], ['agentos.env.stop', 'agentos_env_stop'],
  ['agentos.env.delete', 'agentos_env_delete'], ['agentos.exec', 'agentos_exec'],
  ['agentos.file.read', 'agentos_read_file'], ['agentos.file.write', 'agentos_write_file'],
  ['agentos.snapshot.create', 'agentos_snapshot'], ['agentos.snapshot.restore', 'agentos_snapshot'],
  ['agentos.snapshot.list', 'agentos_snapshot'], ['agentos.env.logs', 'agentos_env_logs'],
  ['agentos.env.attach', 'agentos_env_attach']
]);
const INPUT_KEYS = {
  'agentos.backend.list': [], 'agentos.env.list': [],
  'agentos.env.status': ['id'], 'agentos.env.create': ['backend', 'image', 'catalogId', 'memMb', 'diskGb', 'waitMs'],
  'agentos.env.start': ['id', 'waitMs'], 'agentos.env.stop': ['id'], 'agentos.env.delete': ['id'],
  'agentos.exec': ['id', 'command', 'timeoutMs'],
  'agentos.file.read': ['id', 'path'], 'agentos.file.write': ['id', 'path', 'content'],
  'agentos.snapshot.create': ['id', 'label'], 'agentos.snapshot.restore': ['id', 'label'],
  'agentos.snapshot.list': ['id'], 'agentos.env.logs': ['id'], 'agentos.env.attach': ['id', 'sshPort']
};

export function managedInputDigest(input) {
  return crypto.createHash('sha256').update(JSON.stringify(input)).digest('hex');
}

export function signManagedGrant(claims, sessionKey) {
  if (typeof sessionKey !== 'string' || sessionKey.length < 32) throw fail('INVALID_SESSION_KEY', '托管会话密钥过短');
  const payload = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
  const signature = crypto.createHmac('sha256', sessionKey).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}

export function createHmacAuthorizer({ sessionKey }) {
  if (typeof sessionKey !== 'string' || sessionKey.length < 32) throw fail('INVALID_SESSION_KEY', '未提供可信的 Core 会话密钥');
  return async (request) => {
    const token = request.grant;
    if (typeof token !== 'string' || token.length > 8192) throw fail('APPROVAL_REQUIRED', '授权缺失或异常');
    const [payload, received, excess] = token.split('.');
    if (!payload || !received || excess) throw fail('APPROVAL_REQUIRED', '授权格式错误');
    const expected = crypto.createHmac('sha256', sessionKey).update(payload).digest();
    let actual;
    try { actual = Buffer.from(received, 'base64url'); }
    catch { throw fail('APPROVAL_REQUIRED', '授权签名格式错误'); }
    if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
      throw fail('APPROVAL_REQUIRED', '授权签名不匹配');
    }
    try { return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); }
    catch { throw fail('APPROVAL_REQUIRED', '授权声明无法解析'); }
  };
}

function canonicalHome(location) {
  const resolved = path.resolve(String(location || ''));
  return fs.existsSync(resolved) ? fs.realpathSync.native(resolved) : resolved;
}

export function resolveManagedHome(home, unmanagedHome = process.env.AGENTOS_HOME || path.join(os.homedir(), '.agentos')) {
  if (!home || typeof home !== 'string' || !path.isAbsolute(home)) throw fail('MANAGED_HOME_REQUIRED', 'Core 必须指定独立的托管数据目录');
  const managed = canonicalHome(home);
  const standalone = canonicalHome(unmanagedHome);
  const within = (a, b) => a === b || (!path.relative(a, b).startsWith('..') && !path.isAbsolute(path.relative(a, b)));
  if (within(managed, standalone) || within(standalone, managed)) {
    throw fail('MANAGED_HOME_CONFLICT', '受管数据目录不可与独立 MCP 目录相同或嵌套');
  }
  return managed;
}

function validateRequest(request) {
  validateManagedSchema(request);
  if (!request || typeof request !== 'object' || Array.isArray(request)) throw fail('INVALID_REQUEST', 'request 必须是对象');
  if (Object.keys(request).some((key) => !['operationId', 'capability', 'input', 'contextRef', 'grant', 'limits'].includes(key))) {
    throw fail('INVALID_REQUEST', '不允许请求携带 Actor、Approval 或其它未经 Core 注入的字段');
  }
  if (Buffer.byteLength(JSON.stringify(request)) > MAX_REQUEST_BYTES) throw fail('RESOURCE_LIMIT', '请求超过上限');
  if (typeof request.operationId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{2,127}$/.test(request.operationId)) {
    throw fail('INVALID_REQUEST', 'operationId 格式非法');
  }
  if (!OPS.has(request.capability)) throw fail('INVALID_CAPABILITY', '未知受管能力');
  if (typeof request.contextRef !== 'string' || request.contextRef.length < 3 || request.contextRef.length > 256) throw fail('INVALID_REQUEST', 'contextRef 无效');
  if (typeof request.grant !== 'string' || request.grant.length === 0) throw fail('APPROVAL_REQUIRED', '缺少 Core 授权');
  if (!request.input || typeof request.input !== 'object' || Array.isArray(request.input)) throw fail('INVALID_REQUEST', 'input 必须是对象');
  if (Object.keys(request.input).some((key) => !INPUT_KEYS[request.capability].includes(key))) throw fail('INVALID_REQUEST', '输入包含未声明字段');
  if (request.limits !== undefined && (!request.limits || typeof request.limits !== 'object' || Array.isArray(request.limits))) throw fail('INVALID_REQUEST', 'limits 格式非法');
  if (request.capability !== 'agentos.env.create' && request.capability !== 'agentos.backend.list' && request.capability !== 'agentos.env.list' &&
      typeof request.input.id !== 'string') throw fail('INVALID_REQUEST', '缺少环境 id');
  if (request.capability === 'agentos.exec' && (typeof request.input.command !== 'string' || request.input.command.length > 16_384)) throw fail('INVALID_REQUEST', 'Guest 命令长度非法');
}

function validateGrant(grant, request, namespace, now) {
  validateManagedLimits(grant?.limits);
  if (!grant || typeof grant !== 'object' || Array.isArray(grant) ||
      grant.namespace !== namespace || grant.operationId !== request.operationId ||
      grant.capability !== request.capability || grant.contextRef !== request.contextRef ||
      grant.inputDigest !== managedInputDigest(request.input) ||
      (request.input.id || null) !== (grant.environmentId || null) ||
      ![grant.scopeId, grant.workspaceId, grant.taskId].every((s) => typeof s === 'string' && s.length > 0) ||
      !Number.isFinite(grant.expiresAt) || grant.expiresAt <= now) {
    throw fail('APPROVAL_REQUIRED', 'Core 授权无效、过期或与当前请求不匹配');
  }
  if (SEPARATE_APPROVAL.has(request.capability) && grant.destructiveApproved !== true) {
    throw fail('APPROVAL_REQUIRED', '此操作必须有独立的 Owner 审批');
  }
  return grant;
}

function owned(record, grant) {
  const owner = record && record.managedOwner;
  return Boolean(owner && owner.namespace === grant.namespace && owner.scopeId === grant.scopeId &&
    owner.workspaceId === grant.workspaceId && owner.taskId === grant.taskId);
}

function safeProject(value, depth = 0) {
  if (depth > 6) return '[DEPTH_LIMIT]';
  if (Array.isArray(value)) return value.slice(0, 128).map((item) => safeProject(item, depth + 1));
  if (value && typeof value === 'object') {
    const result = {};
    for (const [key, entry] of Object.entries(value).slice(0, 128)) {
      if (/password|secret|private.?key|token|authorization|credential|(^home$)|diskFile|seedFile|baseImageFile|keyFile|serialLog|pidFile/i.test(key)) continue;
      result[key] = safeProject(entry, depth + 1);
    }
    return result;
  }
  if (typeof value === 'string') return value.replace(/(password|token|secret)\s*[:=]\s*[^\s,;]+/gi, '$1=[REDACTED]');
  return value;
}

function boundedResult(request, raw, grant) {
  const max = Math.min(HARD_OUTPUT_BYTES, Math.max(256, Math.floor(grant.limits?.maxOutputBytes || DEFAULT_OUTPUT_BYTES)));
  const result = safeProject(raw);
  const envelope = { ok: true, operationId: request.operationId, capability: request.capability, result };
  const serialized = JSON.stringify(envelope);
  if (Buffer.byteLength(serialized, 'utf8') <= max) return envelope;
  const truncated = { ok: true, operationId: request.operationId, capability: request.capability,
    result: { preview: '' }, truncated: true };
  const characters = Array.from(JSON.stringify(result));
  let low = 0;
  let high = Math.min(characters.length, max);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    truncated.result.preview = characters.slice(0, mid).join('');
    if (Buffer.byteLength(JSON.stringify(truncated)) <= max) low = mid;
    else high = mid - 1;
  }
  truncated.result.preview = characters.slice(0, low).join('');
  if (Buffer.byteLength(JSON.stringify(truncated)) > max) delete truncated.result.preview;
  return truncated;
}

function normalizeToolResult(result) {
  const text = result && result.content && result.content[0] && result.content[0].text;
  let body;
  try { body = JSON.parse(text); } catch { body = { text }; }
  if (result && result.isError) throw fail(body && body.code || 'BACKEND_FAILURE', '后端拒绝或未完成操作');
  return body;
}

function safeError(error, operationId) {
  const permitted = new Set([
    'INVALID_REQUEST', 'INVALID_CAPABILITY', 'RESOURCE_LIMIT', 'APPROVAL_REQUIRED',
    'SCOPE_DENIED', 'OUTCOME_UNKNOWN', 'HOST_NOT_SUPPORTED', 'ENV_NOT_FOUND',
    'SNAPSHOT_NOT_FOUND', 'ENV_NOT_OWNED', 'BACKEND_FAILURE',
    'PREREQUISITE_MISSING', 'PROTOCOL_VERSION_UNSUPPORTED'
  ]);
  const mapped = ['TOOL_MISSING', 'DISTRO_MISSING'].includes(error?.code) ? 'PREREQUISITE_MISSING' : error?.code;
  const code = permitted.has(mapped) ? mapped : 'BACKEND_FAILURE';
  return { ok: false, operationId: typeof operationId === 'string' ? operationId : null,
    code, message: code === 'OUTCOME_UNKNOWN' ? '操作可能已产生副作用；需人工对账，不得自动重试' : '受管操作未执行或已被拒绝' };
}

export function createManagedDispatcher({ tools, registry, authorize, namespace = 'cetamesh-managed', now = Date.now } = {}) {
  if (typeof authorize !== 'function') throw fail('TRUSTED_AUTHORIZE_REQUIRED', '必须由 CetaMesh Core 提供可信授权校验器');
  if (!registry || typeof registry.get !== 'function' || !tools || typeof tools.call !== 'function') {
    throw fail('MANAGED_CONFIG_INVALID', '缺少受管 Registry 或 tools');
  }
  const cancelled = new Set();

  async function dispatch(request) {
    let recorded = false;
    let effect = false;
    try {
      validateRequest(request);
      const first = validateGrant(await authorize(request), request, namespace, now());
      effect = EFFECTS.has(request.capability);
      if (effect) {
        await registry.beginOperation({ operationId: request.operationId, capability: request.capability,
          namespace, scopeId: first.scopeId });
        recorded = true;
      }
      if (cancelled.has(request.operationId)) throw fail('OUTCOME_UNKNOWN', '该操作已取消，不得尝试执行');

      if (request.capability === 'agentos.env.create' && request.input.backend === 'wsl') {
        throw fail('HOST_NOT_SUPPORTED', 'WSL 尚无受控导入/归属创建流程');
      }
      if (request.capability === 'agentos.env.list') {
        const visible = registry.list().filter((row) => owned(row, first)).map((row) => safeProject({
          id: row.id, backend: row.backend, image: row.image, status: row.status, managedOwner: row.managedOwner
        }));
        return boundedResult(request, { environments: visible }, first);
      }
      if (request.capability !== 'agentos.backend.list' && request.capability !== 'agentos.env.create') {
        let env;
        try { env = registry.get(request.input.id); }
        catch { throw fail('SCOPE_DENIED', '目标环境不可访问'); }
        if (!owned(env, first)) throw fail('SCOPE_DENIED', '目标环境不在授权范围内');
        if (request.capability === 'agentos.env.status') {
          return boundedResult(request, { id: env.id, backend: env.backend, status: env.status, image: env.image }, first);
        }
      }

      // 在真实后端调用之前再次验证，避免长队列中 grant 过期/审批撤销。
      const grant = validateGrant(await authorize(request), request, namespace, now());
      if (['scopeId', 'workspaceId', 'taskId'].some((key) => first[key] !== grant[key])) {
        throw fail('SCOPE_DENIED', '执行前授权范围发生变化');
      }
      const input = { ...request.input };
      if (request.capability === 'agentos.env.delete') input.confirm = true; // 只有已验签的 Core 删除授权可映射为 confirm
      if (request.capability.startsWith('agentos.snapshot.')) input.action = request.capability.split('.').at(-1);
      if (request.capability === 'agentos.exec') {
        const timeout = Math.max(1000, Math.min(870_000, Math.floor(grant.limits?.maxTimeoutMs || 30_000)));
        input.timeoutMs = Math.min(timeout, Math.max(1000, Number(input.timeoutMs) || timeout));
      }
      if (request.capability === 'agentos.env.create') {
        if (!['docker', 'qemu'].includes(input.backend)) throw fail('HOST_NOT_SUPPORTED', '只支持受限 Docker 或 QEMU');
        const memoryCap = grant.limits?.maxMemoryMb;
        const diskCap = grant.limits?.maxDiskGb;
        if (memoryCap && input.memMb && input.memMb > memoryCap) throw fail('RESOURCE_LIMIT', '申请内存超过 Core 配额');
        if (memoryCap && !input.memMb) input.memMb = Math.min(2048, memoryCap);
        if (diskCap && input.diskGb && input.diskGb > diskCap) throw fail('RESOURCE_LIMIT', '申请磁盘超过 Core 配额');
        if (diskCap && !input.diskGb) input.diskGb = Math.min(20, diskCap);
      }
      if (['agentos.env.start', 'agentos.env.create'].includes(request.capability) && input.waitMs && grant.limits?.maxTimeoutMs) {
        input.waitMs = Math.min(input.waitMs, grant.limits.maxTimeoutMs);
      }
      const response = await tools.call(OPS.get(request.capability), input, { trustedManaged: {
        namespace, scopeId: grant.scopeId, workspaceId: grant.workspaceId, taskId: grant.taskId
      } });
      const result = normalizeToolResult(response);
      if (cancelled.has(request.operationId)) throw fail('OUTCOME_UNKNOWN', '操作执行中被取消，需要对账');
      if (recorded) await registry.finishOperation(request.operationId, 'COMPLETED');
      return boundedResult(request, result, grant);
    } catch (error) {
      if (recorded) {
        try { await registry.finishOperation(request.operationId, 'NEEDS_RECONCILIATION'); }
        catch { /* 不能让 journal 写入错误覆盖真实执行不确定性 */ }
      }
      return safeError(error, request && request.operationId);
    }
  }

  return {
    dispatch,
    cancel(operationId) {
      if (typeof operationId === 'string' && operationId.length < 128) cancelled.add(operationId);
      return { cancelled: true, effect: 'unknown', retry: 'requires-reconciliation' };
    }
  };
}
