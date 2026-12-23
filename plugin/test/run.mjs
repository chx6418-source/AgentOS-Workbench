#!/usr/bin/env node
// AgentOS 插件 —— 自包含测试（零依赖，不进项目 scripts/ 聚合器；插件独立交付）。
//
//   node test/run.mjs
//
// 覆盖：util（原子写/锁/下载校验/JSON IO）、registry（并发与 fail-closed）、
// 三后端命令构建器的安全断言（无宿主挂载 / hostfwd 只绑环回 / 无 shell 拼接）、
// ISO9660 seed 往返解析、tools 分发（fake run 离线全链路）、install.mjs 多目标
// 幂等与卸载、MCP server 进程级握手（真实子进程）。
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'agentos-test-'));
let created = 0;
let failed = 0;
const failures = [];

function tmpDir(name) {
  const dir = path.join(TMP_ROOT, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

async function test(name, fn) {
  try {
    await fn();
    created += 1;
    process.stdout.write(`  PASS ${name}\n`);
  } catch (error) {
    failed += 1;
    failures.push({ name, error });
    process.stdout.write(`  FAIL ${name}\n      ${error.stack || error}\n`);
  }
}

// ------------------------------------------------------------- util

const util = await import('../server/util.js');

await test('util: readJsonFile 缺失/损坏/正常', () => {
  const dir = tmpDir('util-json');
  assert.throws(() => util.readJsonFile(path.join(dir, 'nope.json')), (error) => error.code === 'NOT_FOUND');
  const corrupt = path.join(dir, 'bad.json');
  fs.writeFileSync(corrupt, '{oops');
  assert.throws(() => util.readJsonFile(corrupt), (error) => error.code === 'CORRUPT');
  const ok = path.join(dir, 'ok.json');
  fs.writeFileSync(ok, '﻿{"a":1}'); // BOM 应被剥离
  assert.deepEqual(util.readJsonFile(ok), { a: 1 });
});

await test('util: writeJsonAtomic 原子写与幂等覆盖', async () => {
  const file = path.join(tmpDir('util-atomic'), 'data.json');
  util.writeJsonAtomic(file, { list: [1, 2] });
  assert.deepEqual(util.readJsonFile(file), { list: [1, 2] });
  util.writeJsonAtomic(file, { list: [3] });
  assert.deepEqual(util.readJsonFile(file), { list: [3] });
  // 不留临时文件
  const leftovers = fs.readdirSync(path.dirname(file)).filter((name) => name.includes('.tmp-'));
  assert.deepEqual(leftovers, []);
});

await test('util: withLock 串行化并发写', async () => {
  const lockFile = path.join(tmpDir('util-lock'), 'registry.lock');
  const counterFile = path.join(path.dirname(lockFile), 'counter.json');
  util.writeJsonAtomic(counterFile, { n: 0 });
  await Promise.all(Array.from({ length: 8 }, () => util.withLock(lockFile, async () => {
    const current = util.readJsonFile(counterFile);
    await new Promise((resolve) => setTimeout(resolve, 10));
    util.writeJsonAtomic(counterFile, { n: current.n + 1 });
  })));
  assert.equal(util.readJsonFile(counterFile).n, 8);
});

await test('util: downloadToFile data: URL + 清单校验 + 失配清理', async () => {
  const dir = tmpDir('util-download');
  const content = 'hello-agentos-image';
  const hash = crypto.createHash('sha256').update(content).digest('hex');
  const good = path.join(dir, 'good.img');
  await util.downloadToFile(`data:text/plain;base64,${Buffer.from(content).toString('base64')}`, good, {
    checksumUrl: `data:text/plain;base64,${Buffer.from(`${hash}  good.img\n`).toString('base64')}`,
    algorithm: 'sha256'
  });
  assert.equal(fs.readFileSync(good, 'utf8'), content);

  const bad = path.join(dir, 'bad.img');
  await assert.rejects(
    () => util.downloadToFile(`data:text/plain;base64,${Buffer.from(content).toString('base64')}`, bad, {
      checksumUrl: `data:text/plain;base64,${Buffer.from(`${'0'.repeat(64)}  bad.img\n`).toString('base64')}`,
      algorithm: 'sha256'
    }),
    (error) => error.code === 'CHECKSUM_MISMATCH'
  );
  assert.equal(fs.existsSync(bad), false, '校验失败必须删除产物');
});

// ------------------------------------------------------------- registry

const { createRegistry } = await import('../server/registry.js');

await test('registry: init/create/update/remove 全链路', async () => {
  const home = tmpDir('registry-basic');
  const registry = createRegistry({ home });
  registry.init();
  for (const dir of ['images', 'disks', 'logs']) {
    assert.equal(fs.existsSync(path.join(home, dir)), true, `缺目录 ${dir}`);
  }
  const env = await registry.create({ backend: 'docker', image: 'ubuntu:24.04' });
  assert.match(env.id, /^ubuntu-24-04-[0-9a-f]{6}$/);
  assert.equal(registry.get(env.id).image, 'ubuntu:24.04');
  await registry.update(env.id, { status: 'running' });
  assert.equal(registry.get(env.id).status, 'running');
  await registry.remove(env.id);
  assert.throws(() => registry.get(env.id), (error) => error.code === 'ENV_NOT_FOUND');
  assert.equal(fs.existsSync(path.join(home, 'registry.json')), true);
});

await test('registry: 损坏 fail-closed，不静默清空', () => {
  const home = tmpDir('registry-corrupt');
  const registry = createRegistry({ home });
  registry.init();
  fs.writeFileSync(path.join(home, 'registry.json'), '{broken');
  assert.throws(() => registry.list(), (error) => error.code === 'REGISTRY_CORRUPT');
});

await test('registry: 并发 create 无丢失更新', async () => {
  const home = tmpDir('registry-concurrent');
  const registry = createRegistry({ home });
  registry.init();
  await Promise.all(Array.from({ length: 6 }, (_item, index) =>
    registry.create({ backend: 'docker', image: `img:${index}` })));
  assert.equal(registry.list().length, 6);
  assert.equal(new Set(registry.list().map((env) => env.id)).size, 6);
});

await test('registry: persisted secrets are private to current OS user on POSIX', () => {
  const home = path.join(tmpDir('registry-private-parent'), 'private-agentos-home');
  const registry = createRegistry({ home });
  registry.init();
  const file = path.join(home, 'registry.json');
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(file).mode & 0o077, 0, 'registry file must not be readable by other users');
    assert.equal(fs.statSync(home).mode & 0o077, 0, 'new AgentOS home must be private');
  }
});

// ------------------------------------------------------------- 后端安全断言

const { buildCreateArgs } = await import('../server/backends/docker.js');
const { buildQemuArgs, accelFor } = await import('../server/backends/qemu.js');

await test('guest files: filenames cannot inject shell substitutions through read/write/list', async () => {
  const { createDockerBackend } = await import('../server/backends/docker.js');
  const { createWslBackend } = await import('../server/backends/wsl2.js');
  const { createQemuBackend } = await import('../server/backends/qemu.js');
  const registry = createRegistry({ home: tmpDir('guest-quote') });
  const backends = [createDockerBackend(), createWslBackend({ registry, platform: 'win32' }),
    createQemuBackend({ registry, spawnDetached() {} })];
  for (const backend of backends) {
    const commands = [];
    backend.exec = async (_env, command) => { commands.push(command); return { code: 0, stdout: '', stderr: '' }; };
    await backend.readFile({}, '/tmp/$(touch compromised)');
    await backend.writeFile({}, '/tmp/$(touch compromised)', 'data');
    await backend.listFiles({}, '/tmp/$(touch compromised)');
    assert.deepEqual(commands, ["cat -- '/tmp/$(touch compromised)'", "cat > '/tmp/$(touch compromised)'", "ls -la -- '/tmp/$(touch compromised)'"], backend.id);
  }
});

await test('qemu: snapshot and restore refuse a live Guest before qemu-img access', async () => {
  const { createQemuBackend } = await import('../server/backends/qemu.js');
  const registry = createRegistry({ home: tmpDir('qemu-live-snapshot') });
  registry.init();
  const calls = [];
  const backend = createQemuBackend({ registry, spawnDetached() {}, whichImpl: (name) => name,
    runOkImpl: async (args) => { calls.push(args); return { code: 0, stdout: '' }; } });
  backend.isRunning = async () => true;
  const env = { id: 'test-live', diskFile: path.join(registry.paths.disks, 'test-live.qcow2') };
  for (const action of ['snapshot', 'restore']) {
    await assert.rejects(() => backend[action](env, { label: 'clean' }), (error) => error.code === 'ENV_RUNNING');
  }
  assert.equal(calls.length, 0);
});

await test('qemu: failed Windows liveness probe refuses snapshot instead of guessing stopped', async () => {
  if (process.platform !== 'win32') return;
  const { createQemuBackend } = await import('../server/backends/qemu.js');
  const registry = createRegistry({ home: tmpDir('qemu-probe-failed') });
  let mutations = 0;
  const backend = createQemuBackend({ registry, spawnDetached() {}, whichImpl: (name) => name,
    runImpl: async () => ({ code: 1, stdout: '', stderr: 'probe unavailable' }),
    runOkImpl: async () => { mutations++; return { code: 0 }; } });
  await assert.rejects(() => backend.snapshot({ id: 'test-probe', pid: 12345,
    diskFile: path.join(registry.paths.disks, 'test-probe.qcow2') }, { label: 'safe' }),
    (error) => error.code === 'OUTCOME_UNKNOWN');
  assert.equal(mutations, 0);
});
const { parseDistroList } = await import('../server/backends/wsl2.js');

await test('docker: create argv 无宿主挂载/特权/宿主网络', () => {
  const argv = buildCreateArgs('agentos-x', 'ubuntu:24.04');
  const text = argv.join(' ');
  assert.equal(argv.includes('-v'), false, '不得挂载宿主目录');
  assert.equal(argv.includes('--privileged'), false);
  assert.equal(text.includes('--network=host'), false);
  assert.equal(text.includes('--pid=host'), false);
  assert.deepEqual(argv.slice(-2), ['sleep', 'infinity']);
});

await test('qemu: argv hostfwd 只绑环回、无宿主目录直通', () => {
  const argv = buildQemuArgs({
    qemuBin: 'qemu-system-x86_64',
    accel: 'whpx',
    env: {
      diskFile: 'D:/disks/a.qcow2', seedFile: 'D:/disks/a-seed.iso', serialLog: 'D:/logs/a.log',
      pidFile: 'D:/disks/a.pid', sshPort: 34567, memMb: 2048
    }
  });
  const text = argv.join(' ');
  assert.match(text, /hostfwd=tcp:127\.0\.0\.1:\d+-:22/);
  assert.equal(text.includes('virtfs'), false, '不得直通宿主目录');
  assert.equal(text.includes('file=fat:'), false);
  assert.equal(text.includes('9p'), false);
  assert.match(text, /restrict=on/, 'QEMU 默认不得路由 Guest 出站流量');
  assert.equal(text.includes('-display'), true);
});

await test('wsl: 发行版列表解析（含 UTF-16 残留 \\0）', () => {
  const nul = (text) => text.split('').join('\x00');
  const sample = `  NAME            STATE           VERSION\r\n\x00${nul('ubuntu-24.04  Running  2')}\x00\r\n\x00`;
  assert.deepEqual(parseDistroList(sample), ['ubuntu-24.04']);
});

// ------------------------------------------------------------- ISO9660 往返

const { buildSeedIso, cloudInitFiles } = await import('../server/backends/iso9660.js');

function readU32Le(buf, offset) {
  return buf.readUInt32LE(offset);
}

function walkDirRecords(buf, extent, size, visitor) {
  const start = extent * 2048;
  const end = start + size;
  let offset = start;
  while (offset < end) {
    const length = buf[offset];
    if (length === 0) { offset = Math.ceil((offset + 1) / 2048) * 2048; continue; }
    const record = buf.subarray(offset, offset + length);
    visitor(record);
    offset += length;
  }
}

await test('iso9660: PVD/根目录/RR NM/文件内容 往返', () => {
  const files = cloudInitFiles({
    instanceId: 'env-x',
    hostname: 'env-x',
    rootPassword: 'pw-123456',
    sshPublicKey: 'ssh-ed25519 AAAATEST'
  });
  const iso = buildSeedIso({ files });
  // 32KB 系统区后是 PVD
  assert.equal(iso.readUInt8(16 * 2048), 1, 'PVD type');
  assert.equal(iso.subarray(16 * 2048 + 1, 16 * 2048 + 6).toString('ascii'), 'CD001');
  assert.equal(iso.subarray(16 * 2048 + 40, 16 * 2048 + 46).toString('ascii').trim(), 'cidata');
  assert.equal(iso.readUInt8(17 * 2048), 255, '终止符');

  // PVD 里的根目录记录 → 根 extent
  const rootRecord = iso.subarray(16 * 2048 + 156, 16 * 2048 + 190);
  assert.equal(iso.readUInt16LE(16 * 2048 + 128), 2048, 'ECMA-119 logical block size');
  assert.equal(iso.readUInt32LE(16 * 2048 + 80), iso.length / 2048, 'ECMA-119 volume space size');
  const rootExtent = rootRecord.readUInt32LE(2);
  const rootSize = rootRecord.readUInt32LE(10);
  assert.equal(rootRecord[25] & 2, 2, '根目录 flags 含 directory 位');

  const names = {};
  walkDirRecords(iso, rootExtent, rootSize, (record) => {
    const idLen = record[32];
    const flags = record[25];
    const extent = record.readUInt32LE(2);
    const size = record.readUInt32LE(10);
    // Rock Ridge NM：System Use 区扫 'NM'
    const suStart = 33 + idLen + (idLen % 2 === 0 ? 1 : 0);
    let name = null;
    for (let offset = suStart; offset < record.length - 4; offset += 1) {
      if (record[offset] === 0x4E && record[offset + 1] === 0x4D && record[offset + 2] > 5) {
        name = record.subarray(offset + 5, offset + 5 + (record[offset + 2] - 5)).toString('ascii');
        break;
      }
    }
    names[name] = { flags, extent, size };
  });
  assert.ok(names['user-data'], `缺 user-data（解析到：${Object.keys(names)}）`);
  assert.ok(names['meta-data'], `缺 meta-data`);
  assert.equal(names['user-data'].flags & 2, 0, 'user-data 是文件不是目录');
  const userData = iso.subarray(names['user-data'].extent * 2048, names['user-data'].extent * 2048 + names['user-data'].size).toString('utf8');
  assert.match(userData, /^#cloud-config/);
  assert.match(userData, /hostname: env-x/);
  assert.match(userData, /ssh-ed25519 AAAATEST/);
  const metaData = iso.subarray(names['meta-data'].extent * 2048, names['meta-data'].extent * 2048 + names['meta-data'].size).toString('utf8');
  assert.match(metaData, /instance-id: env-x/);
});

// ------------------------------------------------------------- tools 分发（fake run 离线全链路）

function makeFakeRun(options = {}) {
  const calls = [];
  async function fakeRun(argv, opts = {}) {
    calls.push({ argv, opts });
    const text = argv.join(' ');
    const custom = options.handler ? await options.handler(argv, opts, calls.length) : undefined;
    if (custom !== undefined) return custom;
    if (argv[0] === 'docker') {
      if (argv[1] === 'pull' || argv[1] === 'exec') return { code: 0, stdout: 'ok', stderr: '' };
      if (argv[1] === 'container' && argv[2] === 'inspect' && text.includes('cetamesh.agentos.env')) {
        return { code: 0, stdout: argv.at(-1).replace(/^agentos-/, '') + '\n', stderr: '' };
      }
      if (argv[1] === 'container' && argv[2] === 'inspect') return { code: 0, stdout: 'running\n', stderr: '' };
      return { code: 0, stdout: 'ok', stderr: '' };
    }
    if (argv[0] === 'qemu-img') {
      if(argv[1]==='create')fs.writeFileSync(argv.at(-2),'fake-qcow2-disk');
      return { code: 0, stdout: 'ok', stderr: '' };
    }
    if (argv[0] === 'ssh-keygen') {
      const keyFile = argv[argv.indexOf('-f') + 1];
      fs.mkdirSync(path.dirname(keyFile), { recursive: true });
      fs.writeFileSync(keyFile, 'FAKE-PRIVATE-KEY');
      fs.writeFileSync(`${keyFile}.pub`, 'ssh-ed25519 AAAAFAKE fake@host');
      return { code: 0, stdout: '', stderr: '' };
    }
    if (argv[0] === 'ssh') return { code: 0, stdout: options.sshStdout ?? '', stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  }
  return { fakeRun, calls };
}

async function makeTools({ home, handler, sshStdout, platform, policy } = {}) {
  const dir = home || tmpDir(`tools-${crypto.randomBytes(3).toString('hex')}`);
  const { createTools } = await import('../server/tools.js');
  const { detectBackends } = await import('../server/detect.js');
  const { defaultSpawnDetached } = await import('../server/runtime.js');
  const { fakeRun, calls } = makeFakeRun({ handler, sshStdout });
  const registry = createRegistry({ home: dir });
  registry.init();
  const catalog = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'catalog', 'images.json'), 'utf8'));
  const tools = createTools({
    registry,
    catalog,
    detectImpl: async () => ({
      wsl: { available: false, installHint: '管理员 PowerShell 执行：wsl --install（或 wsl --install -d <发行版>）' },
      docker: { available: true, version: '27' },
      qemu: { available: true, version: 'qemu 8' }
    }),
    runImpl: fakeRun,
    whichImpl: (name) => name, // 让 fake run 收到的 argv[0] 就是命令名，便于断言
    runOkImpl: async (argv, opts) => {
      const result = await fakeRun(argv, opts);
      if (result.code !== 0) throw new Error(`fake runOk 失败：${argv.join(' ')}`);
      return result;
    },
    spawnDetached: (argv) => {
      fakeRun(argv, {});
      return { pid: 424242, once: () => { /* 不退出 */ } };
    },
    findPortImpl: async () => 45678,
    platform,
    policy
  });
  return { tools, registry, calls };
}

function parseResult(result) {
  assert.ok(result.content && result.content[0], 'MCP 结果必须有 content');
  return JSON.parse(result.content[0].text);
}

await test('tools: status / backend_list 走 fake 探测', async () => {
  const { tools } = await makeTools();
  const status = parseResult(await tools.call('agentos_status'));
  assert.equal(status.backends.docker, true);
  assert.equal(status.backends.wsl, false);
  const backends = parseResult(await tools.call('agentos_backend_list'));
  assert.match(backends.wsl.installHint, /wsl --install/);
});

await test('tools: environment list never exposes stored Guest credentials', async () => {
  const { tools, registry } = await makeTools();
  await registry.create({ backend: 'qemu', image: 'test-guest', rootPassword: 'DO-NOT-LEAK-THIS-PASSWORD',
    keyFile: '/private/id_ed25519', diskFile: '/private/guest.qcow2', seedFile: '/private/seed.iso' });
  const response = await tools.call('agentos_env_list');
  const text = JSON.stringify(parseResult(response));
  assert.equal(text.includes('DO-NOT-LEAK-THIS-PASSWORD'), false);
  assert.equal(text.includes('/private/id_ed25519'), false);
  assert.equal(text.includes('/private/guest.qcow2'), false);
});

await test('tools: docker create/exec/delete（无宿主挂载断言）', async () => {
  const { tools, registry, calls } = await makeTools();
  const created = parseResult(await tools.call('agentos_env_create', { backend: 'docker', image: 'ubuntu:24.04' }));
  assert.equal(created.env.status, 'running');
  const runArgv = calls.find(({ argv }) => argv[0] === 'docker' && argv[1] === 'run').argv;
  assert.equal(runArgv.includes('-v'), false);
  assert.equal(runArgv.includes('--privileged'), false);

  const exec = parseResult(await tools.call('agentos_exec', { id: created.env.id, command: 'echo hi' }));
  assert.equal(exec.code, 0);
  assert.equal(exec.stdout, 'ok');
  const execArgv = calls.find(({ argv }) => argv[0] === 'docker' && argv[1] === 'exec').argv;
  assert.equal(execArgv.includes('-u'), true);
  assert.equal(execArgv[execArgv.indexOf('-u') + 1], 'root');
  assert.equal(execArgv.includes('sh'), true);

  const denied = await tools.call('agentos_env_delete', { id: created.env.id });
  assert.equal(denied.isError, true, '删除必须 confirm');
  const deleted = parseResult(await tools.call('agentos_env_delete', { id: created.env.id, confirm: true }));
  assert.equal(deleted.result.deleted, true);
  assert.throws(() => registry.get(created.env.id), (error) => error.code === 'ENV_NOT_FOUND');
});

await test('tools: qemu cloud 全链路（下载校验→建盘→seed→start）', async () => {
  const home = tmpDir('tools-qemu');
  // catalog 注入 data: URL 条目，使下载/校验离线可测
  const catalog = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'catalog', 'images.json'), 'utf8'));
  catalog.entries.push({
    id: 'test-cloud', backend: 'qemu', kind: 'cloud', arch: 'x86_64', label: 'test',
    source: {
      url: `data:text/plain;base64,${Buffer.from('FAKE-CLOUD-IMAGE').toString('base64')}`,
      checksumUrl: `data:text/plain;base64,${Buffer.from(`${crypto.createHash('sha256').update('FAKE-CLOUD-IMAGE').digest('hex')}  test-cloud.img\n`).toString('base64')}`,
      algorithm: 'sha256', format: 'img'
    }
  });
  const { createTools } = await import('../server/tools.js');
  const { detectBackends } = await import('../server/detect.js');
  const { fakeRun, calls } = makeFakeRun({});
  const registry = createRegistry({ home });
  registry.init();
  const tools2 = createTools({
    registry, catalog, detectImpl: detectBackends, runImpl: fakeRun,
    whichImpl: (name) => name,
    runOkImpl: async (argv, opts) => {
      const result = await fakeRun(argv, opts);
      if (result.code !== 0) throw new Error(`fake runOk 失败：${argv.join(' ')}`);
      return result;
    },
    spawnDetached: (argv) => {
      fakeRun(argv, {});
      return { pid: 11111, once: () => { /* 常驻 */ } };
    },
    findPortImpl: async () => 45679
  });
  const created = parseResult(await tools2.call('agentos_env_create', { backend: 'qemu', catalogId: 'test-cloud' }));
  assert.equal(created.env.status, 'created');
  assert.match(created.rootPassword, /^agentos-[0-9a-f]{12}$/);
  const seedIso = created.env.seedFile;
  assert.equal(fs.existsSync(seedIso), true);
  const isoBytes = fs.readFileSync(seedIso);
  assert.equal(isoBytes.subarray(16 * 2048 + 1, 16 * 2048 + 6).toString('ascii'), 'CD001');
  assert.equal(fs.existsSync(created.env.baseImageFile), true, '基础镜像应已下载校验');

  const start = parseResult(await tools2.call('agentos_env_start', { id: created.env.id, waitMs: 0 }));
  assert.equal(start.result.status, 'running');
  assert.equal(calls.some(({ argv }) => argv[0] === 'ssh'), false, 'explicit waitMs=0 must not start an unbudgeted SSH wait');
  const qemuArgv = calls.find(({ argv }) => String(argv[0]).includes('qemu-system')).argv;
  assert.match(qemuArgv.join(' '), /hostfwd=tcp:127\.0\.0\.1:45679-:22/);
  assert.equal(registry.get(created.env.id).status, 'running');
});

await test('tools: snapshot（docker commit）与未知工具', async () => {
  const { tools, calls } = await makeTools();
  const env = parseResult(await tools.call('agentos_env_create', { backend: 'docker', image: 'debian:12' }));
  const snap = parseResult(await tools.call('agentos_snapshot', { id: env.env.id, action: 'create', label: 'clean' }));
  assert.ok(snap.result.image.startsWith('agentos-snap/'));
  const unknown = await tools.call('agentos_nope', {});
  assert.equal(unknown.isError, true);
  assert.ok(calls.length > 0);
});

await test('wsl: legacy distro deletion is denied without unregister', async () => {
  const { tools, registry, calls } = await makeTools({ platform: 'win32' });
  const env = await registry.create({ backend: 'wsl', distro: 'Ubuntu', image: 'Ubuntu', source: 'external' });
  const response = await tools.call('agentos_env_delete', { id: env.id, confirm: true });
  assert.equal(response.isError, true);
  assert.equal(parseResult(response).code, 'ENV_NOT_OWNED');
  assert.equal(calls.some(({ argv }) => argv.includes('--unregister')), false);
  assert.equal(registry.get(env.id).distro, 'Ubuntu', 'legacy distro record must be retained');
});

await test('wsl: managed snapshot receives registry and uses owned distro', async () => {
  const { tools, registry, calls } = await makeTools({ platform: 'win32' });
  const env = await registry.create({
    backend: 'wsl', distro: 'agentos-owned-fixture', image: 'agentos-owned-fixture',
    ownership: { kind: 'agentos-managed', resourceId: 'agentos-owned-fixture' }
  });
  const response = await tools.call('agentos_snapshot', { id: env.id, action: 'create', label: 'safe' });
  assert.equal(response.isError, undefined, JSON.stringify(parseResult(response)));
  assert.ok(calls.some(({ argv }) => argv.includes('--export') && argv.includes('agentos-owned-fixture')));
});

await test('wsl: snapshot label cannot escape the owned data directory', async () => {
  const { tools, registry, calls } = await makeTools({ platform: 'win32' });
  const env = await registry.create({
    backend: 'wsl', distro: 'agentos-path-fixture', image: 'agentos-path-fixture',
    ownership: { kind: 'agentos-managed', resourceId: 'agentos-path-fixture' }
  });
  const response = await tools.call('agentos_snapshot', { id: env.id, action: 'create', label: '../../escape' });
  assert.equal(response.isError, true);
  assert.equal(parseResult(response).code, 'INVALID_SNAPSHOT_LABEL');
  assert.equal(calls.some(({ argv }) => argv.includes('--export')), false);
});

await test('docker: named snapshot restores the exact saved image', async () => {
  const { tools, registry, calls } = await makeTools();
  const created = parseResult(await tools.call('agentos_env_create', { backend: 'docker', image: 'ubuntu:24.04' }));
  const id = created.env.id;
  const snap = parseResult(await tools.call('agentos_snapshot', { id, action: 'create', label: 'clean' }));
  const restored = await tools.call('agentos_snapshot', { id, action: 'restore', label: 'clean' });
  assert.equal(restored.isError, undefined, JSON.stringify(parseResult(restored)));
  assert.equal(parseResult(restored).result.image, snap.result.image);
  assert.equal(registry.get(id).snapshots.some((row) => row.label === 'clean' && row.image === snap.result.image), true);
  assert.ok(calls.some(({ argv }) => argv[0] === 'docker' && argv[1] === 'run' && argv.includes(snap.result.image)));
});

await test('docker: restoring an unknown snapshot fails before removing a container', async () => {
  const { tools, calls } = await makeTools();
  const created = parseResult(await tools.call('agentos_env_create', { backend: 'docker', image: 'alpine:3.20' }));
  const before = calls.length;
  const response = await tools.call('agentos_snapshot', { id: created.env.id, action: 'restore', label: 'missing' });
  assert.equal(response.isError, true);
  assert.equal(parseResult(response).code, 'SNAPSHOT_NOT_FOUND');
  assert.equal(calls.slice(before).some(({ argv }) => argv[0] === 'docker' && argv[1] === 'rm'), false);
});

await test('docker: mismatched resource ownership label blocks stop and delete', async () => {
  let mismatch = false;
  const { tools, registry, calls } = await makeTools({ handler: (argv) => {
    if (mismatch && argv[0] === 'docker' && argv.join(' ').includes('cetamesh.agentos.env')) {
      return { code: 0, stdout: 'a-different-env\n', stderr: '' };
    }
    return undefined;
  } });
  const created = parseResult(await tools.call('agentos_env_create', { backend: 'docker', image: 'debian:12' }));
  mismatch = true;
  const before = calls.length;
  const stopped = await tools.call('agentos_env_stop', { id: created.env.id });
  assert.equal(stopped.isError, true);
  assert.equal(parseResult(stopped).code, 'ENV_NOT_OWNED');
  const deleted = await tools.call('agentos_env_delete', { id: created.env.id, confirm: true });
  assert.equal(deleted.isError, true);
  assert.equal(parseResult(deleted).code, 'ENV_NOT_OWNED');
  assert.equal(calls.slice(before).some(({ argv }) => argv[0] === 'docker' && ['stop', 'rm'].includes(argv[1])), false);
  assert.ok(registry.get(created.env.id));
});

await test('docker: create defaults cap privilege, network and resources', async () => {
  const { tools, calls } = await makeTools();
  await tools.call('agentos_env_create', { backend: 'docker', image: 'alpine:3.20' });
  const argv = calls.find(({ argv }) => argv[0] === 'docker' && argv[1] === 'run').argv;
  assert.ok(argv.includes('--network=none'));
  assert.ok(argv.includes('--cap-drop=ALL'));
  assert.ok(argv.includes('--security-opt=no-new-privileges'));
  assert.ok(argv.includes('--memory=2048m'));
  assert.ok(argv.includes('--pids-limit=256'));
  assert.ok(argv.some((arg) => arg.startsWith('--label=cetamesh.agentos.env=')));
});

await test('docker: managed memory profile is enforced in actual container create argv', async () => {
  const { tools, calls } = await makeTools();
  await tools.call('agentos_env_create', { backend: 'docker', image: 'alpine:3.20', memMb: 512 });
  const argv = calls.find(({ argv }) => argv[0] === 'docker' && argv[1] === 'run').argv;
  assert.ok(argv.includes('--memory=512m'), 'memory constraint should not silently use default 2048m');
});

await test('mcp: unmanaged policy blocks mutation before backend access by default', async () => {
  const { createUnmanagedPolicy } = await import('../server/policy.js');
  const { tools, calls } = await makeTools({ policy: createUnmanagedPolicy({ allowRoot: false }) });
  for (const [name, args] of [
    ['agentos_env_create', { backend: 'docker', image: 'ubuntu:24.04' }],
    ['agentos_exec', { id: 'missing', command: 'whoami' }],
    ['agentos_env_delete', { id: 'missing', confirm: true }],
    ['agentos_write_file', { id: 'missing', path: '/tmp/x', content: 'x' }],
    ['agentos_snapshot', { id: 'missing', action: 'restore', label: 'clean' }]
  ]) {
    const response = await tools.call(name, args);
    assert.equal(response.isError, true, `should deny ${name}`);
    assert.equal(parseResult(response).code, 'UNMANAGED_ROOT_DISABLED');
  }
  assert.equal(calls.length, 0, 'policy gate should run before any backend commands');
});

await test('mcp: unmanaged read-only tools remain available without root opt-in', async () => {
  const { createUnmanagedPolicy } = await import('../server/policy.js');
  const { tools } = await makeTools({ policy: createUnmanagedPolicy({ allowRoot: false }) });
  const status = await tools.call('agentos_status');
  assert.equal(status.isError, undefined);
  const listing = await tools.call('agentos_env_list');
  assert.deepEqual(parseResult(listing).environments, []);
  const snapshotList = await tools.call('agentos_snapshot', { id: 'missing', action: 'list' });
  assert.equal(parseResult(snapshotList).code, 'ENV_NOT_FOUND', 'list must get beyond policy gate');
});

await test('mcp: explicit standalone opt-in allows root execution but no managed host capability', async () => {
  const { createUnmanagedPolicy } = await import('../server/policy.js');
  const { tools } = await makeTools({ policy: createUnmanagedPolicy({ allowRoot: true }) });
  const created = await tools.call('agentos_env_create', { backend: 'docker', image: 'ubuntu:24.04' });
  assert.equal(created.isError, undefined, JSON.stringify(parseResult(created)));
  assert.equal(parseResult(created).env.backend, 'docker');
  assert.equal(tools.listTools().some((item) => item.name.startsWith('cetamesh_')), false);
});

await test('managed: real Docker tool creates a registry record bound to trusted Core scope', async () => {
  const { createManagedDispatcher, managedInputDigest } = await import('../server/managed/dispatcher.mjs');
  const { tools, registry } = await makeTools();
  const request = { operationId: 'managed-create-docker', capability: 'agentos.env.create',
    contextRef: 'task-attempt:fixture', grant: 'test-only',
    input: { backend: 'docker', image: 'alpine:3.20' } };
  const authorize = () => ({
    namespace: 'cetamesh-managed', scopeId: 'workspace-main-task-1', workspaceId: 'ws-main', taskId: 'task-1',
    contextRef: request.contextRef, operationId: request.operationId, capability: request.capability,
    inputDigest: managedInputDigest(request.input), environmentId: null, expiresAt: Date.now() + 15_000,
    limits: { maxOutputBytes: 8192 }
  });
  const managed = createManagedDispatcher({ tools, registry, authorize, namespace: 'cetamesh-managed' });
  const response = await managed.dispatch(request);
  assert.equal(response.ok, true, JSON.stringify(response));
  const saved = registry.get(response.result.env.id);
  assert.deepEqual(saved.managedOwner, {
    namespace: 'cetamesh-managed', scopeId: 'workspace-main-task-1', workspaceId: 'ws-main', taskId: 'task-1'
  });
  assert.equal(registry.getOperation(request.operationId).status, 'COMPLETED');
});

// ------------------------------------------------------------- install.mjs

const { runInstaller } = await import('../install.mjs');

function captureConsole(fn) {
  const originals = [process.stdout.write, process.stderr.write];
  const lines = [];
  process.stdout.write = (chunk) => { lines.push(String(chunk)); return true; };
  process.stderr.write = (chunk) => { lines.push(String(chunk)); return true; };
  try {
    return { lines, result: fn() };
  } finally {
    process.stdout.write = originals[0];
    process.stderr.write = originals[1];
  }
}

await test('install: dsh 追加/幂等/卸载，不碰 whalebridge 块与用户条目', () => {
  const home = tmpDir('install-dsh');
  const profileDir = path.join(home, 'profiles', 'web');
  fs.mkdirSync(profileDir, { recursive: true });
  const patchFile = path.join(profileDir, 'cordis.patch.yml');
  fs.writeFileSync(patchFile, [
    '# === whalebridge MCP BEGIN ===',
    '- insert:',
    '    - id: mcp-web-search-safe',
    '      config:',
    '        serverName: web-search-safe',
    '# === whalebridge MCP END ===',
    '- insert:',
    '    - id: user-own-server',
    '      config:',
    '        serverName: user-own',
    ''
  ].join('\n'));

  captureConsole(() => runInstaller(['--target', 'dsh', '--dsh-home', home]));
  const afterInstall = fs.readFileSync(patchFile, 'utf8');
  assert.match(afterInstall, /# === agentos MCP BEGIN ===/);
  assert.match(afterInstall, /id: mcp-agentos/);
  assert.match(afterInstall, /mcp-web-search-safe/, 'whalebridge 块必须原样保留');
  assert.match(afterInstall, /user-own-server/, '用户自建条目必须原样保留');

  const { lines: secondLines } = captureConsole(() => runInstaller(['--target', 'dsh', '--dsh-home', home]));
  assert.match(secondLines.join('\n'), /已是最新/, '重复安装必须幂等');
  assert.equal(fs.readFileSync(patchFile, 'utf8').match(/id: mcp-agentos/g).length, 1, '不得重复注册');

  captureConsole(() => runInstaller(['--target', 'dsh', '--dsh-home', home, '--uninstall']));
  const afterUninstall = fs.readFileSync(patchFile, 'utf8');
  assert.equal(afterUninstall.includes('agentos MCP'), false, '卸载应移除 agentos 块');
  assert.match(afterUninstall, /mcp-web-search-safe/, '卸载不得影响 whalebridge 块');
  assert.match(afterUninstall, /user-own-server/, '卸载不得影响用户条目');
});

await test('install: codex 目标走 CODEX_HOME + 幂等', () => {
  const home = tmpDir('install-codex');
  const original = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  try {
    captureConsole(() => runInstaller(['--target', 'codex']));
    const file = path.join(home, 'config.toml');
    const text = fs.readFileSync(file, 'utf8');
    assert.match(text, /\[mcp_servers\.agentos\]/);
    assert.ok(text.includes(JSON.stringify(process.execPath)), 'command 应指向当前 node');
    assert.ok(text.includes('index.mjs'), 'args 应指向 server 入口');
    const { lines: secondLines } = captureConsole(() => runInstaller(['--target', 'codex']));
    assert.match(secondLines.join('\n'), /已是最新/);
  } finally {
    if (original === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = original;
  }
});

await test('install: unmanaged root opt-in is emitted only with explicit installer flag', () => {
  const defaultOutput = captureConsole(() => runInstaller(['--target', 'generic'])).lines.join('');
  assert.equal(defaultOutput.includes('AGENTOS_UNMANAGED_ALLOW_ROOT'), false);
  const optedIn = captureConsole(() => runInstaller(['--target', 'generic', '--allow-unmanaged-root'])).lines.join('');
  assert.match(optedIn, /"AGENTOS_UNMANAGED_ALLOW_ROOT": "1"/);
  const dshHome = tmpDir('install-opt-in-dsh');
  const profilePath = path.join(dshHome, 'profiles', 'web');
  fs.mkdirSync(profilePath, { recursive: true });
  const patchFile = path.join(profilePath, 'cordis.patch.yml');
  fs.writeFileSync(patchFile, '');
  captureConsole(() => runInstaller(['--target', 'dsh', '--dsh-home', dshHome]));
  assert.equal(fs.readFileSync(patchFile, 'utf8').includes('AGENTOS_UNMANAGED_ALLOW_ROOT'), false);
  captureConsole(() => runInstaller(['--target', 'dsh', '--dsh-home', dshHome, '--allow-unmanaged-root']));
  assert.match(fs.readFileSync(patchFile, 'utf8'), /AGENTOS_UNMANAGED_ALLOW_ROOT: '1'/);
});

// ------------------------------------------------------------- MCP server 进程级端到端

await test('mcp: initialize / tools/list / tools/call / ping / 未知方法', async () => {
  const home = tmpDir('mcp-e2e');
  const child = spawn(process.execPath, [path.join(PLUGIN_ROOT, 'server', 'index.mjs')], {
    env: { ...process.env, AGENTOS_HOME: home },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  });
  const responses = [];
  let buffer = '';
  const pending = [];
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    for (;;) {
      const newline = buffer.indexOf('\n');
      if (newline < 0) break;
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      const message = JSON.parse(line);
      const waiter = pending.shift();
      if (waiter) waiter(message);
      else responses.push(message);
    }
  });
  let stderrText = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderrText += chunk; });

  function request(payload, { timeoutMs = 15_000 } = {}) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`超时等待响应：${payload.method}`)), timeoutMs);
      pending.push((message) => {
        clearTimeout(timer);
        resolve(message);
      });
      child.stdin.write(`${JSON.stringify(payload)}\n`);
    });
  }

  try {
    const init = await request({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    assert.equal(init.result.protocolVersion, '2024-11-05');
    assert.equal(init.result.serverInfo.name, 'agentos');
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

    const list = await request({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const names = list.result.tools.map((tool) => tool.name);
    assert.ok(names.includes('agentos_exec'), `缺 agentos_exec：${names}`);
    assert.ok(names.length >= 13, `工具数量异常：${names.length}`);

    const call = await request({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'agentos_status', arguments: {} } });
    assert.match(call.result.content[0].text, /agentos/i);
    // JSON.stringify 会把路径反斜杠转义，比对转义后的形态
    assert.ok(call.result.content[0].text.includes(JSON.stringify(home).slice(1, -1)), 'status 应包含数据目录');

    const denied = await request({ jsonrpc: '2.0', id: 31, method: 'tools/call', params: { name: 'agentos_exec', arguments: { id: 'missing', command: 'whoami' } } });
    assert.equal(denied.result.isError, true);
    assert.equal(JSON.parse(denied.result.content[0].text).code, 'UNMANAGED_ROOT_DISABLED', 'actual stdio entry must enforce default read-only');

    const ping = await request({ jsonrpc: '2.0', id: 4, method: 'ping' });
    assert.deepEqual(ping.result, {});

    const unknown = await request({ jsonrpc: '2.0', id: 5, method: 'no/such/method' });
    assert.equal(unknown.error.code, -32601);
  } finally {
    child.kill();
  }
  await new Promise((resolve) => child.on('exit', resolve));
});

// ------------------------------------------------------------- 卫生：插件源码禁裸 catch

await test('hygiene: 插件源码无空白 catch 块（原始扫描）', () => {
  const offenders = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      if (!/\.(js|mjs)$/.test(entry.name)) continue;
      const code = fs.readFileSync(full, 'utf8');
      // 只拦"完全空白"的 catch 块；带说明注释的静默吞掉允许（与仓库红线精神一致）。
      // 正则用字符串拼装，避免本测试源码里的模式文本自匹配。
      const bareCatch = new RegExp(['catch\\s*(?:\\([^)]*\\))?', '\\s*\\{\\s*\\}'].join(''));
      if (bareCatch.test(code)) offenders.push(path.relative(PLUGIN_ROOT, full));
    }
  }
  walk(PLUGIN_ROOT);
  assert.deepEqual(offenders, [], `catch 必须带说明注释或真实处理：${offenders.join('、')}`);
});

// ------------------------------------------------------------- 控制台（UI 服务端）

await test('downloadToFile: 重试路径最终如实报错（网络类失败重试 3 次）', async () => {
  const dir = tmpDir('util-retry');
  const file = path.join(dir, 'x.img');
  await assert.rejects(
    () => util.downloadToFile(`data:text/plain;base64,${Buffer.from('short').toString('base64')}`, file, {
      expectedSize: 999999 // 必然 SIZE_MISMATCH（可重试类），走满重试后如实抛出
    }),
    (error) => error.code === 'SIZE_MISMATCH'
  );
});

await test('ui-server: 纯 API 引擎 + console.json 发现协议 + token 鉴权（fake tools）', async () => {
  const { createUiServer } = await import('../server/ui-server.js');
  const home = tmpDir('ui-server');
  const registry = createRegistry({ home });
  registry.init();
  const { tools } = await makeTools({ home });
  const catalog = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'catalog', 'images.json'), 'utf8'));
  const installCalls = [];
  const ui = createUiServer({
    tools, registry, catalogLoader: () => catalog, version: 'test',
    runInstaller: (argv) => { installCalls.push(argv); },
    registrationStatusImpl: () => ({ dsh: { registered: true, file: 'D:\\x\\cordis.patch.yml' }, claude: { registered: false }, codex: { registered: false } })
  });
  const { url, port } = await ui.listen();
  const base = `http://127.0.0.1:${port}`;
  const token = url.includes('t=') ? '' : ui.token;
  try {
    // 发现文件：原生控制台据此连接；含 port/token/pid
    const discovery = JSON.parse(fs.readFileSync(path.resolve(home, 'console.json'), 'utf8'));
    assert.equal(discovery.port, port);
    assert.equal(discovery.token, ui.token);
    assert.equal(discovery.pid, process.pid);

    // 无网页资源：只有 API
    const root = await fetch(`${base}/`);
    assert.equal(root.status, 404);
    const rootBody = await root.json();
    assert.match(rootBody.error, /API/);

    // API 无 token → 401；token 不符 → 401
    assert.equal((await fetch(`${base}/api/overview`)).status, 401);
    assert.equal((await fetch(`${base}/api/overview?t=wrong`)).status, 401);

    const auth = (p) => `${base}/api/${p}?t=${ui.token}`;
    const overview = await (await fetch(auth('overview'))).json();
    assert.equal(overview.home, path.resolve(home));

    const settings = await (await fetch(auth('settings'))).json();
    assert.equal(settings.registrations.dsh.registered, true);
    assert.equal(settings.limits.execTimeoutMaxMs, 870000);

    const catalogData = await (await fetch(auth('catalog'))).json();
    assert.ok(catalogData.entries.length >= 10);

    // 创建 → 删除（走 tools 分发，fake run）
    const created = await (await fetch(auth('call'), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tool: 'agentos_env_create', args: { backend: 'docker', image: 'ubuntu:24.04' } })
    })).json();
    assert.equal(created.isError, false);
    assert.equal(created.env.status, 'running');
    const envId = created.env.id;

    const deleted = await (await fetch(auth('call'), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tool: 'agentos_env_delete', args: { id: envId, confirm: true } })
    })).json();
    assert.equal(deleted.isError, false);

    // 白名单外工具 → 403
    const blocked = await (await fetch(auth('call'), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tool: 'agentos_unknown', args: {} })
    })).json();
    assert.match(blocked.error, /白名单/);

    // 安装目标 API（捕获 runInstaller 调用）
    const installed = await (await fetch(auth('install-target'), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: 'dsh', action: 'install' })
    })).json();
    assert.equal(installed.ok, true);
    assert.deepEqual(installCalls[0], ['--target', 'dsh']);
  } finally {
    await ui.close();
  }
  // 引擎关闭后应清理发现文件
  assert.equal(fs.existsSync(path.resolve(home, 'console.json')), false, 'close() 必须清理 console.json');
  void token;
});

// ------------------------------------------------------------- System Host managed 契约套件

await import('./managed.mjs');
await (await import('./setup.mjs')).runSetupTests(test);
await (await import('./windows11.mjs')).runWindows11Tests(test);
await (await import('./network-analysis.mjs')).runNetworkAnalysisTests(test);
await (await import('./project-api.mjs')).runProjectApiTests(test);
await (await import('./project-client.mjs')).runProjectClientTests(test);
await (await import('./display.mjs')).runDisplayTests(test);
await (await import('./windows-display.mjs')).runWindowsDisplayTests(test);
await (await import('./windows-install.mjs')).runWindowsInstallTests(test);
await (await import('./guest-control.mjs')).runGuestControlTests(test);
await (await import('./cpu-policy.mjs')).runCpuPolicyTests(test);
await (await import('./runtime-monitor.mjs')).runRuntimeMonitorTests(test);
await (await import('./linux-desktop-control.mjs')).runLinuxDesktopControlTests(test);
await (await import('./qemu-preflight.mjs')).runQemuPreflightTests(test);
await (await import('./linux-desktop.mjs')).runLinuxDesktopTests(test);
await (await import('./android.mjs')).runAndroidTests(test);
await (await import('./ios.mjs')).runIosTests(test);
await (await import('./windows-connection.mjs')).runWindowsConnectionTests(test);

// ------------------------------------------------------------- 汇总

process.stdout.write(`\n共 ${created + failed} 项：PASS ${created} · FAIL ${failed}\n`);
if (failed > 0) {
  process.stdout.write(`失败清单：\n${failures.map(({ name }) => `  - ${name}`).join('\n')}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write(`临时目录保留在：${TMP_ROOT}\n`);
}
