#!/usr/bin/env node
// CetaMesh System Host 纯契约测试。绝不调用宿主的 VM/Docker/WSL。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { createRegistry } from '../server/registry.js';
import { createManagedDispatcher, createHmacAuthorizer, signManagedGrant, resolveManagedHome } from '../server/managed/dispatcher.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentos-managed-test-'));
let passed = 0;
let failed = 0;

async function test(name, fn) {
  try { await fn(); passed += 1; process.stdout.write(`  PASS ${name}\n`); }
  catch (error) { failed += 1; process.stdout.write(`  FAIL ${name}: ${error.stack || error}\n`); }
}

function fixture(id) {
  const registry = createRegistry({ home: path.join(dir, id) });
  registry.init();
  const calls = [];
  const tools = {
    async call(name, input, context) {
      calls.push({ name, input, context });
      if (name === 'agentos_exec') return { content: [{ type: 'text', text: JSON.stringify({ code: 0, stdout: 'long'.repeat(100_000), rootPassword: 'secret' }) }] };
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] };
    }
  };
  const now = Date.now();
  const authorized = {
    namespace: 'cetamesh-managed', scopeId: 'scope-A', workspaceId: 'ws-A', taskId: 'task-A',
    operationId: '', contextRef: 'task-attempt:fixture', capability: '', expiresAt: now + 60_000,
    limits: { maxOutputBytes: 512, maxTimeoutMs: 2000 }
  };
  const grantFor = (request, changes = {}) => ({
    ...authorized, operationId: request.operationId, capability: request.capability,
    environmentId: request.input?.id ?? null,
    inputDigest: crypto.createHash('sha256').update(JSON.stringify(request.input)).digest('hex'),
    destructiveApproved: true,
    ...changes
  });
  const authorize = (request) => grantFor(request);
  const dispatcher = createManagedDispatcher({ tools, registry, authorize, namespace: 'cetamesh-managed' });
  return { registry, tools, calls, dispatcher, grantFor, authorize };
}

function request(operationId, capability, input = {}) {
  return { operationId, capability, input, contextRef: 'task-attempt:fixture', grant: 'fixture-from-core' };
}

await test('managed: missing trusted authorize callback fails closed', () => {
  assert.throws(() => createManagedDispatcher({ tools: {}, registry: {}, namespace: 'cetamesh-managed' }),
    (error) => error.code === 'TRUSTED_AUTHORIZE_REQUIRED');
});

await test('managed: unowned or cross-task environment ID is refused without backend call', async () => {
  const f = fixture('scope');
  const env = await f.registry.create({ backend: 'docker', image: 'ubuntu:24.04', managedOwner: {
    namespace: 'cetamesh-managed', scopeId: 'scope-B', workspaceId: 'ws-B', taskId: 'task-B'
  } });
  const response = await f.dispatcher.dispatch(request('op-cross-scope', 'agentos.env.delete', { id: env.id }));
  assert.equal(response.ok, false);
  assert.equal(response.code, 'SCOPE_DENIED');
  assert.equal(f.calls.length, 0);
  assert.ok(f.registry.get(env.id));
});

await test('managed: granted guest exec is scoped, timeout-limited and output-capped', async () => {
  const f = fixture('exec');
  const env = await f.registry.create({ backend: 'docker', image: 'ubuntu:24.04', managedOwner: {
    namespace: 'cetamesh-managed', scopeId: 'scope-A', workspaceId: 'ws-A', taskId: 'task-A'
  } });
  const response = await f.dispatcher.dispatch(request('op-exec', 'agentos.exec', { id: env.id, command: 'date', timeoutMs: 90_000 }));
  assert.equal(response.ok, true, JSON.stringify(response));
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].input.timeoutMs, 2000);
  assert.equal(f.calls[0].context.trustedManaged.namespace, 'cetamesh-managed');
  assert.equal(response.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(response), 'utf8') <= 1024);
  assert.equal(JSON.stringify(response).includes('secret'), false);
});

await test('managed: unknown effect or cancellation never auto-retries', async () => {
  const f = fixture('replay');
  const env = await f.registry.create({ backend: 'docker', image: 'ubuntu:24.04', managedOwner: {
    namespace: 'cetamesh-managed', scopeId: 'scope-A', workspaceId: 'ws-A', taskId: 'task-A'
  } });
  const original = request('op-uncertain', 'agentos.exec', { id: env.id, command: 'do-something' });
  f.dispatcher.cancel('op-uncertain');
  const cancelled = await f.dispatcher.dispatch(original);
  assert.equal(cancelled.code, 'OUTCOME_UNKNOWN');
  assert.equal(f.calls.length, 0);
  const retry = await f.dispatcher.dispatch(original);
  assert.equal(retry.code, 'OUTCOME_UNKNOWN');
  const other = await f.dispatcher.dispatch(request('op-uncertain', 'agentos.env.stop', { id: env.id }));
  assert.equal(other.code, 'OUTCOME_UNKNOWN');
  assert.equal(f.calls.length, 0);
  const restarted = createManagedDispatcher({ tools: f.tools, registry: f.registry, authorize: f.authorize, namespace: 'cetamesh-managed' });
  assert.equal((await restarted.dispatch(original)).code, 'OUTCOME_UNKNOWN', 'persisted journal blocks replay after host restart');
});

await test('managed: expiry, mismatched grants and model-supplied actor are rejected', async () => {
  const f = fixture('invalid');
  const expired = createManagedDispatcher({ tools: { call() { throw Error('must not invoke'); } }, registry: f.registry,
    namespace: 'cetamesh-managed', authorize: (req) => f.grantFor(req, { expiresAt: Date.now() - 1000 }) });
  assert.equal((await expired.dispatch(request('expired', 'agentos.backend.list'))).code, 'APPROVAL_REQUIRED');
  const forged = request('model-identity', 'agentos.backend.list');
  forged.actorId = 'owner';
  assert.equal((await f.dispatcher.dispatch(forged)).code, 'INVALID_REQUEST');
});

await test('managed: HMAC grant cannot be forged, replayed onto another capability or used expired', async () => {
  const key = 'a'.repeat(64);
  const f = fixture('signed');
  const signed = createHmacAuthorizer({ sessionKey: key });
  const base = request('signed-one', 'agentos.backend.list');
  base.grant = signManagedGrant({
    namespace: 'cetamesh-managed', scopeId: 'scope-A', workspaceId: 'ws-A', taskId: 'task-A',
    operationId: base.operationId, capability: base.capability, contextRef: base.contextRef,
    expiresAt: Date.now() + 60_000, limits: { maxOutputBytes: 512 }, environmentId: null,
    inputDigest: crypto.createHash('sha256').update(JSON.stringify(base.input)).digest('hex')
  }, key);
  const live = createManagedDispatcher({ tools: f.tools, registry: f.registry, namespace: 'cetamesh-managed', authorize: signed });
  assert.equal((await live.dispatch(base)).ok, true);
  assert.equal((await live.dispatch({ ...base, operationId: 'signed-two' })).code, 'APPROVAL_REQUIRED');
  assert.equal((await live.dispatch({ ...base, grant: base.grant + 'tamper', operationId: 'signed-three' })).code, 'APPROVAL_REQUIRED');
});

await test('managed: data home cannot overlap independent MCP home', () => {
  const unmanaged = path.join(dir, 'unmanaged');
  assert.throws(() => resolveManagedHome(unmanaged, unmanaged), (error) => error.code === 'MANAGED_HOME_CONFLICT');
  assert.throws(() => resolveManagedHome(path.join(unmanaged, 'managed'), unmanaged), (error) => error.code === 'MANAGED_HOME_CONFLICT');
  assert.ok(resolveManagedHome(path.join(dir, 'managed'), unmanaged).endsWith('managed'));
});

await test('managed: signed resource cap applies even when create omits resource values', async () => {
  const f = fixture('quota');
  const req = request('quota-create', 'agentos.env.create', { backend: 'docker', image: 'alpine:3.20' });
  const dispatcher = createManagedDispatcher({ tools: f.tools, registry: f.registry, namespace: 'cetamesh-managed',
    authorize: (r) => f.grantFor(r, { limits: { maxMemoryMb: 512, maxOutputBytes: 2048 } }) });
  const response = await dispatcher.dispatch(req);
  assert.equal(response.ok, true, JSON.stringify(response));
  assert.equal(f.calls[0].input.memMb, 512);
});

await test('managed: stdio launcher requires Core secret and enforces signed grant', async () => {
  const entry = path.resolve('server/managed/stdio.mjs');
  const key = 'b'.repeat(64);
  const home = path.join(dir, 'stdio-home');
  const child = spawn(process.execPath, [entry], { cwd: path.resolve('.'), stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, CETAMESH_AGENTOS_MANAGED_HOME: home, CETAMESH_AGENTOS_SESSION_KEY: key } });
  let buffer = '';
  const pending = new Map();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const frame = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      const resolve = pending.get(frame.id);
      if (resolve) { pending.delete(frame.id); resolve(frame); }
    }
  });
  child.stderr.resume();
  function send(id, method, params) {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`managed stdio timeout: ${method}`)), 5000);
      pending.set(id, (response) => { clearTimeout(timeout); resolve(response); });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }
  try {
    const hello = await send(1, 'managed/hello');
    assert.equal(hello.result.protocol, 'cetamesh.agentos.managed.v1');
    const req = request('stdio-allowed', 'agentos.env.list');
    req.grant = signManagedGrant({
      namespace: 'cetamesh-managed', scopeId: 'scope-A', workspaceId: 'ws-A', taskId: 'task-A',
      operationId: req.operationId, capability: req.capability, contextRef: req.contextRef,
      environmentId: null, inputDigest: crypto.createHash('sha256').update(JSON.stringify(req.input)).digest('hex'),
      expiresAt: Date.now() + 60_000
    }, key);
    const result = await send(2, 'managed/request', req);
    assert.equal(result.result.ok, true, JSON.stringify(result));
    assert.deepEqual(result.result.result.environments, []);
    const unsigned = await send(3, 'managed/request', request('stdio-denied', 'agentos.env.list'));
    assert.equal(unsigned.result.code, 'APPROVAL_REQUIRED');
  } finally {
    child.kill();
    await new Promise((resolve) => child.once('exit', resolve));
  }
  const missing = spawn(process.execPath, [entry], { cwd: path.resolve('.'), stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, CETAMESH_AGENTOS_MANAGED_HOME: path.join(dir, 'invalid'), CETAMESH_AGENTOS_SESSION_KEY: '' } });
  missing.stdout.resume(); missing.stderr.resume();
  const exit = await new Promise((resolve) => missing.once('exit', resolve));
  assert.equal(exit, 1, 'missing Core secret must fail launch');
});

await test('managed: malformed inputs fail before any backend action or journal entry', async () => {
  const cases = [
    ['agentos.env.create', { backend: 'docker', image: 'alpine', memMb: '512' }],
    ['agentos.env.create', { backend: 'docker', image: 'alpine', memMb: -1 }],
    ['agentos.env.create', { backend: 'docker', image: 'alpine', diskGb: 1.5 }],
    ['agentos.env.create', { backend: 'docker' }],
    ['agentos.env.start', { id: 'env-1', waitMs: -1 }],
    ['agentos.exec', { id: 'env-1', command: '' }],
    ['agentos.exec', { id: 'env-1', command: 'date', timeoutMs: '1000' }],
    ['agentos.file.write', { id: 'env-1', path: '/tmp/test', content: {} }],
    ['agentos.file.read', { id: 'env-1', path: 'C:\\private' }],
    ['agentos.file.read', { id: 'env-1', path: '/tmp/../private' }],
    ['agentos.file.read', { id: 'env-1', path: '/../private' }],
    ['agentos.file.read', { id: 'env-1', path: '/tmp/\u0000private' }],
    ['agentos.snapshot.restore', { id: 'env-1' }],
    ['agentos.env.attach', { id: 'env-1', sshPort: 70000 }]
  ];
  for (const [i, [capability, input]] of cases.entries()) {
    const f = fixture(`invalid-input-${i}`);
    const op = `invalid-input-${i}`;
    const response = await f.dispatcher.dispatch(request(op, capability, input));
    assert.equal(response.code, 'INVALID_REQUEST', JSON.stringify({ capability, input, response }));
    assert.equal(f.calls.length, 0);
    assert.equal(f.registry.getOperation(op), null);
  }
});

await test('managed: malformed signed quotas are refused instead of widened by coercion', async () => {
  for (const [i, limits] of [{ maxMemoryMb: -1 }, { maxTimeoutMs: '2000' },
    { maxOutputBytes: 0 }, { maxDiskGb: 0.5 }, { maxCpu: 999 }, { constructor: 1 }, { toString: 1 }].entries()) {
    const f = fixture(`bad-limits-${i}`);
    const dispatcher = createManagedDispatcher({ tools: f.tools, registry: f.registry,
      authorize: (r) => f.grantFor(r, { limits }) });
    const response = await dispatcher.dispatch(request(`bad-limits-${i}`, 'agentos.env.create', { backend: 'docker', image: 'alpine' }));
    assert.equal(response.code, 'APPROVAL_REQUIRED', JSON.stringify({ limits, response }));
    assert.equal(f.calls.length, 0);
  }
});

await test('managed: escaped multibyte output obeys the exact signed byte cap', async () => {
  const f = fixture('escaped-output');
  const dispatcher = createManagedDispatcher({ registry: f.registry,
    tools: { async call() { return { content: [{ text: JSON.stringify({ text: '\"\\\n中'.repeat(10000) }) }] }; } },
    authorize: (r) => f.grantFor(r, { limits: { maxOutputBytes: 512 } }) });
  const result = await dispatcher.dispatch(request('bounded-output', 'agentos.backend.list'));
  assert.equal(result.ok, true);
  assert.equal(result.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 512, JSON.stringify(result));
});

await test('managed: second authorization cannot change the scope checked for ownership', async () => {
  const f = fixture('scope-change');
  const env = await f.registry.create({ backend: 'docker', managedOwner: {
    namespace: 'cetamesh-managed', scopeId: 'scope-A', workspaceId: 'ws-A', taskId: 'task-A'
  } });
  let checks = 0;
  const dispatcher = createManagedDispatcher({ tools: f.tools, registry: f.registry,
    authorize: (r) => f.grantFor(r, ++checks === 1 ? {} : { scopeId: 'scope-B' }) });
  const result = await dispatcher.dispatch(request('changed-scope', 'agentos.exec', { id: env.id, command: 'date' }));
  assert.equal(result.code, 'SCOPE_DENIED');
  assert.equal(f.calls.length, 0);
});

await test('managed: missing backend prerequisite retains a stable actionable code', async () => {
  const f = fixture('missing-prerequisite');
  const dispatcher = createManagedDispatcher({ registry: f.registry, authorize: f.authorize,
    tools: { async call() { return { isError: true, content: [{ text: '{"code":"TOOL_MISSING"}' }] }; } } });
  const response = await dispatcher.dispatch(request('missing-backend', 'agentos.backend.list'));
  assert.equal(response.code, 'PREREQUISITE_MISSING');
});

process.stdout.write(`Managed: PASS ${passed} · FAIL ${failed}\n`);
if (failed) process.exitCode = 1;
