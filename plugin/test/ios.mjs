import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const UDID = '01234567-89AB-CDEF-0123-456789ABCDEF';
const RUNTIME = 'com.apple.CoreSimulator.SimRuntime.iOS-18-0';
const TYPE = 'com.apple.CoreSimulator.SimDeviceType.iPhone-16';

async function fixture() {
  const module = await import('../server/backends/ios.js').catch(() => ({}));
  assert.equal(typeof module.createIosBackend, 'function', 'iOS backend must be implemented');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agentos-ios-'));
  const key = path.join(home, 'owner key'); const hosts = path.join(home, 'known_hosts');
  fs.writeFileSync(key, 'TEST PLACEHOLDER NOT A KEY'); fs.writeFileSync(hosts, 'mac.example ssh-ed25519 AAAATEST\n');
  const records = new Map([['ios-test', { id: 'ios-test', backend: 'ios', status: 'new' }]]);
  const registry = { home, get(id) { if (!records.has(id)) throw new Error('missing'); return structuredClone(records.get(id)); }, async update(id, patch) { const row = { ...records.get(id), ...patch }; records.set(id, row); return structuredClone(row); } };
  const calls = []; let devices = []; let customResponse = null;
  const runImpl = async (argv, options) => {
    const request = JSON.parse(options.input); calls.push({ argv, options, request });
    let response;
    if (customResponse) return customResponse(request);
    if (request.action === 'list') response = { runtimes: [{ identifier: RUNTIME, name: 'iOS 18.0', version: '18.0', isAvailable: true }, { identifier: 'com.apple.CoreSimulator.SimRuntime.tvOS-18-0', isAvailable: true }], devicetypes: [{ identifier: TYPE, name: 'iPhone 16', productFamily: 'iPhone' }], devices: { [RUNTIME]: devices } };
    else if (request.action === 'create') { devices = [{ udid: UDID, name: request.name, state: 'Shutdown', isAvailable: true }]; response = { udid: UDID }; }
    else if (request.action === 'start') { devices[0].state = 'Booted'; response = {}; }
    else if (request.action === 'stop') { devices[0].state = 'Shutdown'; response = {}; }
    else if (request.action === 'delete') { devices = []; response = {}; }
    else if (request.action === 'screenshot') response = { data: Buffer.from([137,80,78,71,13,10,26,10]).toString('base64'), mimeType: 'image/png' };
    else response = {};
    return { code: 0, stdout: JSON.stringify({ ok: true, ...response }), stderr: '' };
  };
  const connection = module.createIosConnectionService({ registry, canManage: () => true });
  const backend = module.createIosBackend({ registry, platform: 'win32', connectionService: connection, runImpl, whichImpl: () => 'ssh-test' });
  const configure = () => connection.save({ mode: 'ssh', host: 'mac.example', user: 'owner', port: 22, privateKeyPath: key, knownHostsPath: hosts });
  const prepare = async () => { await configure(); const env = registry.get('ios-test'); const patch = await backend.prepare(env, { runtimeId: RUNTIME, deviceTypeId: TYPE }); return registry.update(env.id, patch); };
  return { module, registry, backend, connection, configure, prepare, calls, key, hosts, home, setDevices(value) { devices = value; }, setResponse(fn) { customResponse = fn; }, cleanup() { fs.rmSync(home, { recursive: true, force: true }); } };
}

export async function runIosTests(test) {
  await test('ios: no Mac configuration is honestly unavailable and never starts SSH', async () => {
    const f = await fixture(); try { const result = await f.backend.listDevices(); assert.equal(result.available, false); assert.match(result.reason, /需要Mac、Xcode、已安装iOS运行时及SSH连接/); assert.equal(f.calls.length, 0); await assert.rejects(() => f.backend.prepare(f.registry.get('ios-test'), {}), { code: 'IOS_NOT_CONFIGURED' }); } finally { f.cleanup(); }
  });
  await test('ios: only Owner can save persistent connections; key material never appears in public config', async () => {
    const f = await fixture(); try {
      const denied = f.module.createIosConnectionService({ registry: f.registry });
      await assert.rejects(() => denied.save({}), { code: 'OWNER_REQUIRED' });
      await f.configure(); const state = f.connection.status(); assert.equal(state.configured, true); assert.equal(state.host, 'mac.example'); assert.equal(state.hasPrivateKey, true); assert.equal(JSON.stringify(state).includes(f.key), false);
      const reloaded = f.module.createIosConnectionService({ registry: f.registry }); assert.equal(reloaded.status().connectionId, state.connectionId);
      assert.equal(fs.readFileSync(path.join(f.home, 'ios-connection.json'), 'utf8').includes('TEST PLACEHOLDER'), false);
    } finally { f.cleanup(); }
  });
  await test('ios: validates SSH destinations, authentication file paths, ports and forbids secret contents', async () => {
    const f = await fixture(); try { for (const patch of [{ host: '-oProxyCommand=evil' }, { host: 'mac;touch pwn' }, { user: 'a$(evil)' }, { port: 0 }, { port: '22 -o' }, { privateKey: 'PRIVATE KEY' }, { password: 'secret' }, { privateKeyPath: '-key' }, { knownHostsPath: path.join(f.home, 'missing') }]) {
      await assert.rejects(() => f.connection.save({ mode: 'ssh', host: 'mac.example', user: 'owner', port: 22, privateKeyPath: f.key, knownHostsPath: f.hosts, ...patch }), { code: 'INVALID_IOS_CONNECTION' });
    } assert.equal(f.calls.length, 0); } finally { f.cleanup(); }
  });
  await test('ios: strict host-key checking and fixed remote command carry data through stdin only', async () => {
    const f = await fixture(); try { await f.configure(); const result = await f.backend.listDevices(); assert.equal(result.available, true); assert.deepEqual(result.runtimes.map((r) => r.identifier), [RUNTIME]);
      const { argv, options } = f.calls[0]; assert.ok(argv.includes('StrictHostKeyChecking=yes')); assert.ok(argv.includes('BatchMode=yes')); assert.ok(argv.includes('IdentitiesOnly=yes')); assert.ok(argv.includes('PasswordAuthentication=no')); assert.ok(argv.includes('ClearAllForwardings=yes')); assert.ok(argv.includes('PermitLocalCommand=no')); assert.ok(argv.includes('ProxyCommand=none')); assert.ok(argv.includes('ProxyJump=none')); assert.ok(argv.includes('-F')); assert.ok(argv.includes('UserKnownHostsFile=' + String.fromCharCode(34) + f.hosts.replaceAll(String.fromCharCode(92), '/') + String.fromCharCode(34))); assert.ok(argv.includes('GlobalKnownHostsFile=none')); assert.equal(options.input.includes('"action":"list"'), true); assert.equal(argv.at(-1).includes('mac.example'), false);
    } finally { f.cleanup(); }
  });
  await test('ios: create/start/stop/delete target only recorded owned simulator with matching remote name', async () => {
    const f = await fixture(); try { const env = await f.prepare(); assert.equal(env.ios.udid, UDID); assert.ok(env.ios.name.startsWith('CetaMesh-')); assert.equal(await f.backend.isRunning(env), false); assert.equal((await f.backend.start(env)).status, 'running'); assert.equal(await f.backend.isRunning(env), true); assert.equal((await f.backend.stop(env)).status, 'stopped'); assert.equal((await f.backend.delete(env)).deleted, true); assert.equal(f.calls.at(-1).request.udid, UDID); } finally { f.cleanup(); }
  });
  await test('ios: supplied UDID, changed connection and foreign simulator name never grant lifecycle ownership', async () => {
    const f = await fixture(); try { let env = await f.prepare(); let before = f.calls.length; await assert.rejects(() => f.backend.delete({ ...env, ios: { ...env.ios, udid: 'AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE' } }), { code: 'ENV_NOT_OWNED' }); assert.equal(f.calls.length, before);
      f.setDevices([{ udid: UDID, name: 'My personal iPhone', state: 'Shutdown', isAvailable: true }]); await assert.rejects(() => f.backend.delete(env), { code: 'ENV_NOT_OWNED' }); assert.equal(f.calls.some((c) => c.request.action === 'delete'), false);
      await f.connection.save({ mode: 'ssh', host: 'another-mac.example', user: 'owner', port: 22, privateKeyPath: f.key, knownHostsPath: f.hosts }); before = f.calls.length; await assert.rejects(() => f.backend.start(env), { code: 'ENV_NOT_OWNED' }); assert.equal(f.calls.length, before);
    } finally { f.cleanup(); }
  });
  await test('ios: rejects unavailable/non-iOS runtimes and wrong device types before create', async () => {
    const f = await fixture(); try { await f.configure(); for (const options of [{ runtimeId: 'com.apple.CoreSimulator.SimRuntime.tvOS-18-0', deviceTypeId: TYPE }, { runtimeId: RUNTIME, deviceTypeId: 'arbitrary' }]) await assert.rejects(() => f.backend.prepare(f.registry.get('ios-test'), options), { code: 'IOS_RUNTIME_UNAVAILABLE' }); assert.equal(f.calls.some((c) => c.request.action === 'create'), false); } finally { f.cleanup(); }
  });
  await test('ios: app path command injection remains literal stdin data; generic host operations are refused', async () => {
    const f = await fixture(); try { const env = await f.prepare(); await f.backend.start(env); const appPath = "/Users/owner/Build/My '$(touch PWN)` app.app"; await f.backend.installApp(env, { appPath }); const call = f.calls.at(-1); assert.equal(call.request.appPath, appPath); assert.equal(call.argv.some((arg) => arg.includes('touch PWN')), false);
      for (const method of ['exec', 'readFile', 'writeFile', 'listFiles', 'snapshot', 'restore', 'listSnapshots']) await assert.rejects(() => f.backend[method](env, 'x'), { code: 'IOS_UNSUPPORTED' });
      await assert.rejects(() => f.backend.installApp(env, { appPath: '/tmp/../secret.app' }), { code: 'INVALID_APP_PATH' });
    } finally { f.cleanup(); }
  });
  await test('ios: screenshot is bounded validated PNG and transport errors suppress credentials and screenshot bytes', async () => {
    const f = await fixture(); try { const env = await f.prepare(); await f.backend.start(env); const shot = await f.backend.screenshot(env); assert.equal(shot.mimeType, 'image/png'); assert.equal(shot.bytes, 8);
      f.setResponse((req) => req.action === 'list' ? { code: 1, stdout: 'PRIVATE-SCREENSHOT', stderr: 'password=SUPERSECRET privatekey=' + f.key } : null); await assert.rejects(() => f.backend.status(env), (error) => !error.message.includes('SUPERSECRET') && !error.message.includes(f.key) && !error.message.includes('PRIVATE-SCREENSHOT') && error.code === 'IOS_CONNECTION_FAILED');
    } finally { f.cleanup(); }
  });
  await test('ios: OpenSSH expansion tokens in selected files cannot change the authenticated host file', async () => {
    const f = await fixture(); try { const expanded = path.join(f.home, '${HOME}-%h'); fs.writeFileSync(expanded, 'test'); await assert.rejects(() => f.connection.save({ mode: 'ssh', host: 'mac.example', user: 'owner', port: 22, privateKeyPath: f.key, knownHostsPath: expanded }), { code: 'INVALID_IOS_CONNECTION' }); } finally { f.cleanup(); }
  });
  await test('ios: saving identical settings preserves ownership while host changes invalidate it', async () => {
    const f = await fixture(); try { const env = await f.prepare(); await f.configure(); assert.equal((await f.backend.status(env)).status, 'stopped'); await f.connection.save({ mode: 'ssh', host: 'another-mac.example', user: 'owner', port: 22, privateKeyPath: f.key, knownHostsPath: f.hosts }); await assert.rejects(() => f.backend.delete(env), { code: 'ENV_NOT_OWNED' }); } finally { f.cleanup(); }
  });
  await test('ios: changing trusted host-key file invalidates simulator ownership before SSH', async () => {
    const f = await fixture(); try { const env = await f.prepare(); fs.appendFileSync(f.hosts, '# changed trust\n'); const before = f.calls.length; await assert.rejects(() => f.backend.delete(env), { code: 'ENV_NOT_OWNED' }); assert.equal(f.calls.length, before); } finally { f.cleanup(); }
  });
  await test('ios: excessive and malformed screenshots fail without returning arbitrary data', async () => {
    const f = await fixture(); try { const env = await f.prepare(); await f.backend.start(env); const inventory = { code: 0, stdout: JSON.stringify({ ok: true, runtimes: [], devicetypes: [], devices: { [RUNTIME]: [{ udid: UDID, name: env.ios.name, state: 'Booted' }] } }) }; for (const data of ['x'.repeat(410000), 'not a base64 PNG']) { f.setResponse((req) => req.action === 'list' ? inventory : { code: 0, stdout: JSON.stringify({ ok: true, mimeType: 'image/png', data }) }); await assert.rejects(() => f.backend.screenshot(env), { code: 'IOS_SCREENSHOT_LIMIT' }); } } finally { f.cleanup(); }
  });
  await test('ios: prepare refuses an environment registered to another backend before remote creation', async () => {
    const f = await fixture(); try { await f.configure(); await f.registry.update('ios-test', { backend: 'docker' }); await assert.rejects(() => f.backend.prepare({ id: 'ios-test', backend: 'ios' }, { runtimeId: RUNTIME, deviceTypeId: TYPE }), { code: 'INVALID_ENV' }); assert.equal(f.calls.length, 0); } finally { f.cleanup(); }
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let failed = 0; let passed = 0;
  await runIosTests(async (name, fn) => { try { await fn(); passed++; console.log('PASS ' + name); } catch (error) { failed++; console.error('FAIL ' + name, error); } });
  console.log(`iOS: ${passed} PASS / ${failed} FAIL`); process.exitCode = failed ? 1 : 0;
}

