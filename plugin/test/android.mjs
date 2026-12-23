#!/usr/bin/env node
// Real filesystem / fake SDK process boundary. Never starts an Android process.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { EventEmitter } from 'node:events';

export async function runAndroidTests(test) {
  const { createAndroidBackend, detectAndroidBackend, createAndroidSetupService } = await import('../server/backends/android.js');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentos-android-test-'));
  let index = 0;
  function fixture({ installed = true, platform = 'linux' } = {}) {
    const home = path.join(temp, `case-${++index}`);
    const sdk = path.join(home, 'sdk');
    const ext = platform === 'win32' ? '.exe' : '';
    const scriptExt = platform === 'win32' ? '.bat' : '';
    for (const file of [`emulator/emulator${ext}`, `platform-tools/adb${ext}`,
      `cmdline-tools/latest/bin/avdmanager${scriptExt}`, `cmdline-tools/latest/bin/sdkmanager${scriptExt}`,
      'cmdline-tools/latest/lib/avdmanager-classpath.jar', 'cmdline-tools/latest/lib/sdkmanager-classpath.jar']) {
      fs.mkdirSync(path.dirname(path.join(sdk, file)), { recursive: true });
      fs.writeFileSync(path.join(sdk, file), '');
    }
    if (installed) {
      const image = path.join(sdk, 'system-images/android-35/google_apis/x86_64');
      fs.mkdirSync(image, { recursive: true });
      fs.writeFileSync(path.join(image, 'package.xml'), '<localPackage path="system-images;android-35;google_apis;x86_64"/>');
      fs.writeFileSync(path.join(image, 'system.img'), 'fixture');
    }
    const env = { id: 'android-test', backend: 'android', storageDir: path.join(home, 'install') };
    const calls = [];
    let online = false, avdName = 'agentos-android-test', offline = false;
    let spawnError = null;
    const runner = async (argv, options = {}) => {
      calls.push({ argv, options });
      const result = { code: 0, stdout: '', stderr: '' };
      if (argv.includes('create') && argv.includes('avd')) {
        const avdPath = argv[argv.indexOf('-p') + 1];
        fs.mkdirSync(avdPath, { recursive: true });
        fs.writeFileSync(path.join(avdPath, 'config.ini'), 'AvdId=agentos-android-test\n');
        fs.writeFileSync(path.join(options.env.ANDROID_AVD_HOME, 'agentos-android-test.ini'), `path=${avdPath}\n`);
      } else if (argv.at(-1) === 'devices') {
        result.stdout = 'List of devices attached\n' + (online ? `${env.androidSerial}\t${offline ? 'offline' : 'device'}\n` : '');
      } else if (argv.slice(-3).join(' ') === 'emu avd name') {
        if (online && !offline) result.stdout = `${avdName}\nOK\n`;
        else { result.code = 1; result.stderr = 'device not found'; }
      } else if (argv.includes('kill')) online = false;
      else if (argv.includes('-accel-check')) { result.code = 1; result.stdout = 'acceleration unavailable'; }
      else if (argv.at(-1) === 'getprop sys.boot_completed') result.stdout = '1\n';
      else if (argv.includes('shell')) result.stdout = 'guest result';
      return result;
    };
    const options = { registry: { home }, platform, env: { ANDROID_SDK_ROOT: sdk }, whichImpl: (name) => name === 'java' ? '/java' : null,
      runImpl: runner, runOkImpl: runner, portAvailableImpl: async () => true, processAliveImpl: () => false,
      spawnDetached(argv, opts) { calls.push({ argv, options: opts, spawn: true }); if (spawnError) throw spawnError; online = true; return { pid: 1234, once() {} }; }
    };
    const backend = createAndroidBackend(options);
    return { home, sdk, env, options, backend, calls, setOnline: (value) => { online = value; },
      setAvdName: (value) => { avdName = value; }, setOffline: (value) => { offline = value; },
      setSpawnError: (value) => { spawnError = value; },
      async prepare() { Object.assign(env, await backend.prepare(env, { systemImage: 'system-images;android-35;google_apis;x86_64' })); return env; }
    };
  }
  try {
    await test('android: missing SDK yields actionable prerequisite result without process execution', async () => {
      let calls = 0;
      const result = await detectAndroidBackend({ env: {}, platform: 'linux', homeDir: temp, whichImpl: () => null, runImpl: async () => { calls++; } });
      assert.equal(result.available, false);
      assert.equal(result.code, 'ANDROID_SDK_MISSING');
      assert.match(result.installHint, /ANDROID_SDK_ROOT/);
      assert.equal(calls, 0);
    });
    await test('android: detection distinguishes SDK tools from installed system image readiness', async () => {
      const f = fixture({ installed: false });
      const result = await detectAndroidBackend(f.options);
      assert.equal(result.available, false);
      assert.equal(result.installed, true);
      assert.equal(result.code, 'ANDROID_SYSTEM_IMAGE_MISSING');
    });
    await test('android: prepare refuses downloads and creates no AVD when selected system image is absent', async () => {
      const f = fixture({ installed: false });
      await assert.rejects(f.prepare(), { code: 'ANDROID_SYSTEM_IMAGE_MISSING' });
      assert.equal(f.calls.length, 0);
      assert.equal(fs.existsSync(path.join(f.env.storageDir, 'android')), false);
    });
    await test('android: prepare creates deterministic AVD in private storage and reports non-root capabilities', async () => {
      const f = fixture(); await f.prepare();
      assert.equal(f.env.avdName, 'agentos-android-test');
      assert.equal(f.env.avdPath, path.join(f.env.storageDir, 'android', 'device.avd'));
      assert.equal(f.env.capabilities.root, false);
      const create = f.calls.find((call) => call.argv.includes('create'));
      assert.equal(create.options.input, 'no\n');
      assert.equal(create.argv.includes('--force') || create.argv.includes('-f'), false);
      assert.equal(create.options.env.ANDROID_AVD_HOME, path.join(f.env.storageDir, 'android', 'avd'));
    });
    await test('android: Windows bat SDK tools execute through Java without host shell', async () => {
      const f = fixture({ platform: 'win32' }); await f.prepare();
      const call = f.calls.find((item) => item.argv.includes('create'));
      assert.equal(call.argv[0], '/java');
      assert.ok(call.argv.includes('com.android.sdklib.tool.AvdManagerCli'));
      assert.ok(call.argv.some((arg) => arg.endsWith('avdmanager-classpath.jar')));
      assert.equal(call.argv.some((arg) => /cmd\.exe|powershell/i.test(arg)), false);
    });
    await test('android: prepare rejects traversal IDs and unowned preexisting Android storage', async () => {
      const f = fixture();
      await assert.rejects(f.backend.prepare({ ...f.env, id: '../shared' }, {}), { code: 'INVALID_ENV' });
      fs.mkdirSync(path.join(f.env.storageDir, 'android'), { recursive: true });
      fs.writeFileSync(path.join(f.env.storageDir, 'android', 'keep.txt'), 'owned by user');
      await assert.rejects(f.prepare(), { code: 'ENV_NOT_OWNED' });
      assert.equal(f.calls.length, 0);
    });
    await test('android: start uses scoped serial, software GPU and acceleration fallback without mounts or forwarding', async () => {
      const f = fixture(); f.env.memMb = 3072; await f.prepare();
      const result = await f.backend.start(f.env, { waitMs: 1000 });
      assert.equal(result.status, 'running'); assert.equal(result.adbReady, true); assert.equal(result.accel, 'off');
      assert.match(result.androidSerial, /^emulator-\d+$/);
      const args = f.calls.find((call) => call.spawn).argv;
      assert.equal(args[args.indexOf('-memory') + 1], '3072');
      assert.equal(args[args.indexOf('-gpu') + 1], 'swiftshader');
      assert.equal(args[args.indexOf('-accel') + 1], 'off');
      assert.equal(args.some((arg) => /hostfwd|virtfs|readconfig|grpc/.test(arg)), false);
      assert.ok(args.includes('-no-snapshot')); assert.ok(args.includes('-no-audio'));
      assert.equal(args.includes('-no-window'), false);
      assert.equal(f.calls.find((call) => call.spawn).options.visible, true);
      assert.equal(f.calls.find((call) => call.spawn).options.env.ANDROID_I_WANT_MY_TCG, 'yes');
    });
    await test('android: explicit headless construction suppresses the graphical window', async () => {
      const f = fixture(); await f.prepare();
      const backend = createAndroidBackend({ ...f.options, showWindow: false });
      await backend.start(f.env);
      const launch = f.calls.find((call) => call.spawn);
      assert.ok(launch.argv.includes('-no-window')); assert.equal(launch.options.visible, false);
    });
    await test('android: early hypervisor failure retries once with explicit software emulation opt-in', async () => {
      const f = fixture(); await f.prepare(); const starts = [];
      const backend = createAndroidBackend({ ...f.options,
        runImpl: (argv, options) => argv.includes('-accel-check') ? Promise.resolve({ code: 0, stdout: 'usable', stderr: '' }) : f.options.runImpl(argv, options),
        spawnDetached(argv, options) {
          starts.push({ argv, options });
          if (starts.length === 1) { const child = new EventEmitter(); child.pid = 2345; setImmediate(() => child.emit('exit', 1)); return child; }
          return f.options.spawnDetached(argv, options);
        }
      });
      const result = await backend.start(f.env);
      assert.equal(starts.length, 2); assert.equal(result.accel, 'off');
      assert.equal(starts[1].argv[starts[1].argv.indexOf('-accel') + 1], 'off');
      assert.equal(starts[1].options.env.ANDROID_I_WANT_MY_TCG, 'yes');
    });
    await test('android: a process spawn failure is a start error, not running status', async () => {
      const f = fixture(); await f.prepare(); f.setSpawnError(Error('denied'));
      await assert.rejects(f.backend.start(f.env), { code: 'ANDROID_START_FAILED' });
    });
    await test('android: synchronous launch failure restores the marker and permits retry', async () => {
      const f = fixture(); await f.prepare();
      const marker = path.join(f.env.storageDir, 'android', '.agentos-android.json');
      const before = fs.readFileSync(marker, 'utf8');
      f.setSpawnError(Error('fixture launch failure'));
      await assert.rejects(f.backend.start(f.env), { code: 'ANDROID_START_FAILED' });
      assert.equal(fs.readFileSync(marker, 'utf8'), before);
      assert.equal(f.env.consolePort, undefined);
      assert.equal(await f.backend.isRunning(f.env), false);
      f.setSpawnError(null);
      const result = await f.backend.start(f.env);
      assert.equal(result.status, 'running');
    });
    await test('android: exec verifies AVD ownership before guest shell and scopes every adb action', async () => {
      const f = fixture(); await f.prepare(); await f.backend.start(f.env);
      const before = f.calls.length;
      const result = await f.backend.exec(f.env, 'id; echo "$HOME"');
      assert.equal(result.stdout, 'guest result');
      for (const call of f.calls.slice(before)) {
        assert.deepEqual(call.argv.slice(1, 5), ['-H', '127.0.0.1', '-s', f.env.androidSerial]);
      }
      const shell = f.calls.at(-1);
      assert.deepEqual(shell.argv.slice(-3), ['shell', '-T', 'id; echo "$HOME"']);
    });
    await test('android: serial reused by another AVD blocks exec and stop before side effects', async () => {
      const f = fixture(); await f.prepare(); await f.backend.start(f.env); f.setAvdName('somebody-elses-avd');
      const before = f.calls.length;
      await assert.rejects(f.backend.exec(f.env, 'touch /data/local/tmp/no'), { code: 'ENV_NOT_OWNED' });
      await assert.rejects(f.backend.stop(f.env), { code: 'ENV_NOT_OWNED' });
      assert.equal(f.calls.slice(before).some((call) => call.argv.includes('shell') || call.argv.includes('kill')), false);
    });
    await test('android: guest file paths stay literal through POSIX shell quoting and contents use stdin', async () => {
      const f = fixture(); await f.prepare(); await f.backend.start(f.env);
      await f.backend.writeFile(f.env, "/data/local/tmp/a'$(touch nope)", 'payload');
      assert.equal(f.calls.at(-1).options.input, 'payload');
      assert.equal(f.calls.at(-1).argv.at(-1), "cat > '/data/local/tmp/a'\\''$(touch nope)'");
      assert.equal(await f.backend.readFile(f.env, '/data/local/tmp/a'), 'guest result');
      assert.equal(await f.backend.listFiles(f.env, '/data/local/tmp'), 'guest result');
      await assert.rejects(f.backend.readFile(f.env, 'bad\0path'), { code: 'INVALID_PATH' });
    });
    await test('android: APK installation validates a local absolute file then targets only the owned emulator', async () => {
      const f = fixture(); await f.prepare(); await f.backend.start(f.env);
      const appPath = path.join(f.home, "test app'$(nope).apk"); fs.writeFileSync(appPath, 'APK fixture');
      const result = await f.backend.installApp(f.env, { appPath });
      assert.equal(result.installed, true);
      assert.deepEqual(f.calls.at(-1).argv.slice(1), ['-H', '127.0.0.1', '-s', f.env.androidSerial, 'install', '-r', appPath]);
      for (const value of ['relative.apk', path.join(f.home, 'missing.apk'), path.join(f.home, 'not-apk.txt'), '\\\\server\\share\\remote.apk']) {
        const before = f.calls.length;
        await assert.rejects(f.backend.installApp(f.env, { appPath: value }), { code: 'INVALID_APP_PATH' });
        assert.equal(f.calls.length, before);
      }
      f.setAvdName('foreign-avd');
      const before = f.calls.length;
      await assert.rejects(f.backend.installApp(f.env, { appPath }), { code: 'ENV_NOT_OWNED' });
      assert.equal(f.calls.slice(before).some((call) => call.argv.includes('install')), false);
    });
    await test('android: screenshot captures owned exec-out PNG as bounded base64 without shell conversion', async () => {
      const f = fixture(); await f.prepare(); await f.backend.start(f.env);
      const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aGCEAAAAASUVORK5CYII=', 'base64');
      const backend = createAndroidBackend({ ...f.options, runImpl: async (argv, options) => {
        if (argv.includes('exec-out')) { f.calls.push({ argv, options }); return { code: 0, stdout: png.toString('base64'), stderr: '' }; }
        return f.options.runImpl(argv, options);
      } });
      const image = await backend.screenshot(f.env);
      assert.equal(image.mimeType, 'image/png'); assert.equal(image.bytes, png.length);
      assert.equal(image.data, png.toString('base64'));
      assert.equal(f.calls.at(-1).options.encoding, 'base64');
      assert.deepEqual(f.calls.at(-1).argv.slice(1), ['-H', '127.0.0.1', '-s', f.env.androidSerial, 'exec-out', 'screencap', '-p']);
      f.setAvdName('foreign-avd');
      const before = f.calls.length;
      await assert.rejects(backend.screenshot(f.env), { code: 'ENV_NOT_OWNED' });
      assert.equal(f.calls.slice(before).some((call) => call.argv.includes('exec-out')), false);
    });
    await test('android: screenshot rejects non-PNG, oversized data and failed capture without exposing bytes', async () => {
      const f = fixture(); await f.prepare(); await f.backend.start(f.env);
      const oversized = Buffer.alloc(300 * 1024 + 1); Buffer.from('89504e470d0a1a0a', 'hex').copy(oversized);
      for (const [capture, code] of [
        [{ code: 0, stdout: Buffer.from('not a PNG').toString('base64'), stderr: '' }, 'INVALID_SCREENSHOT'],
        [{ code: 0, stdout: oversized.toString('base64'), stderr: '' }, 'SCREENSHOT_TOO_LARGE'],
        [{ code: 1, stdout: 'do-not-return-image-bytes', stderr: 'failure' }, 'SCREENSHOT_FAILED']
      ]) {
        const backend = createAndroidBackend({ ...f.options, runImpl: (argv, options) => argv.includes('exec-out') ? Promise.resolve(capture) : f.options.runImpl(argv, options) });
        await assert.rejects(backend.screenshot(f.env), (error) => error.code === code && !error.message.includes(capture.stdout));
      }
    });
    await test('android: offline owned serial gives unknown outcome instead of stopped', async () => {
      const f = fixture(); await f.prepare(); await f.backend.start(f.env); f.setOffline(true);
      await assert.rejects(f.backend.isRunning(f.env), { code: 'OUTCOME_UNKNOWN' });
    });
    await test('android: booting live emulator without ADB cannot be restarted or have its disks deleted', async () => {
      const f = fixture();
      const backend = createAndroidBackend({ ...f.options, processAliveImpl: () => true });
      await f.prepare(); await backend.start(f.env); f.setOnline(false);
      await assert.rejects(backend.isRunning(f.env), { code: 'OUTCOME_UNKNOWN' });
      await assert.rejects(backend.start(f.env), { code: 'OUTCOME_UNKNOWN' });
      await assert.rejects(backend.delete(f.env), { code: 'OUTCOME_UNKNOWN' });
      assert.equal(fs.existsSync(f.env.avdPath), true);
    });
    await test('android: occupied port pair blocks spawning rather than touching other emulators', async () => {
      const f = fixture(); await f.prepare();
      const backend = createAndroidBackend({ ...f.options, portAvailableImpl: async () => false });
      await assert.rejects(backend.start(f.env), { code: 'ANDROID_PORT_UNAVAILABLE' });
      assert.equal(f.calls.some((call) => call.spawn), false);
    });
    await test('android: forged path or marker prevents filesystem deletion and device commands', async () => {
      const f = fixture(); await f.prepare();
      const keep = path.join(f.home, 'shared.avd'); fs.mkdirSync(keep);
      await assert.rejects(f.backend.delete({ ...f.env, avdPath: keep }), { code: 'ENV_NOT_OWNED' });
      assert.equal(fs.existsSync(keep), true);
      fs.writeFileSync(path.join(f.env.storageDir, 'android', '.agentos-android.json'), '{}');
      const before = f.calls.length;
      await assert.rejects(f.backend.delete(f.env), { code: 'ENV_NOT_OWNED' });
      assert.equal(f.calls.length, before);
    });
    await test('android: delete stops only its AVD, removes owned data and preserves sibling files', async () => {
      const f = fixture(); await f.prepare(); await f.backend.start(f.env);
      fs.writeFileSync(path.join(f.env.storageDir, 'keep.txt'), 'user data');
      assert.deepEqual(await f.backend.delete(f.env), { deleted: true });
      assert.equal(fs.existsSync(f.env.avdPath), false);
      assert.equal(fs.readFileSync(path.join(f.env.storageDir, 'keep.txt'), 'utf8'), 'user data');
      assert.equal(f.calls.some((call) => call.argv.includes('kill-server') || call.argv.includes('delete')), false);
    });
    await test('android: setup requires explicit license consent before sdkmanager install', async () => {
      const f = fixture({ installed: false }); const setup = createAndroidSetupService(f.options);
      await assert.rejects(setup.prepareRuntime({ systemImage: 'system-images;android-35;google_apis;x86_64' }), { code: 'ANDROID_LICENSE_ACCEPTANCE_REQUIRED' });
      assert.equal(f.calls.length, 0);
      const result = await setup.prepareRuntime({ systemImage: 'system-images;android-35;google_apis;x86_64', acceptLicenses: true });
      assert.ok(result.packages.includes('emulator')); assert.ok(result.packages.includes('platform-tools'));
      assert.equal(f.calls.length, 1);
      assert.ok(f.calls[0].argv.includes('--install'));
      assert.match(f.calls[0].options.input, /^y\n/);
      assert.equal(f.calls[0].argv.includes('--licenses'), false, 'does not accept unrelated package licenses');
    });
    await test('android: setup rejects SDK package injection and does not claim incomplete install is ready', async () => {
      const f = fixture({ installed: false }); const setup = createAndroidSetupService(f.options);
      await assert.rejects(setup.prepareRuntime({ systemImage: '--uninstall', acceptLicenses: true }), { code: 'INVALID_SYSTEM_IMAGE' });
      const result = await setup.prepareRuntime({ systemImage: 'system-images;android-35;google_apis;x86_64', acceptLicenses: true });
      assert.equal(result.ready, false);
    });
    await test('android: privileged control verifies root after ADB restart and refuses production images',async()=>{
      const f=fixture();await f.prepare();await f.backend.start(f.env);let production=true,uid='0';
      const backend=createAndroidBackend({...f.options,runImpl:async(argv,options)=>{if(argv.at(-1)==='root')return {code:0,stdout:production?'adbd cannot run as root in production builds':'restarting adbd as root',stderr:''};if(argv.at(-1)==='id -u')return {code:0,stdout:uid,stderr:''};return f.options.runImpl(argv,options);}});
      await assert.rejects(()=>backend.enableRoot(f.env),e=>e.code==='UNSUPPORTED_PRIVILEGE');production=false;uid='2000';await assert.rejects(()=>backend.enableRoot(f.env),e=>e.code==='UNSUPPORTED_PRIVILEGE');uid='0';assert.equal((await backend.enableRoot(f.env)).root,true);
    });
    await test('android: graphical input validates coordinates and rejects unsupported right clicks and Unicode',async()=>{
      const f=fixture();await f.prepare();await f.backend.start(f.env);
      for(const input of [{action:'click',x:'1; reboot',y:2},{action:'click',x:1,y:2,button:'right'},{action:'text',text:'中文'}])await assert.rejects(()=>f.backend.desktopInput(f.env,input));
      const result=await f.backend.desktopInput(f.env,{action:'click',x:20,y:30});assert.equal(result.sent,true);assert.equal(f.calls.at(-1).argv.at(-1),'input tap 20 30');
    });
  } finally {
    const resolved = path.resolve(temp);
    if (!resolved.startsWith(path.resolve(os.tmpdir()) + path.sep) || !path.basename(resolved).startsWith('agentos-android-test-')) throw Error('unsafe test cleanup');
    fs.rmSync(resolved, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  let passed = 0, failed = 0;
  await runAndroidTests(async (name, fn) => {
    try { await fn(); passed++; process.stdout.write(`  PASS ${name}\n`); }
    catch (error) { failed++; process.stdout.write(`  FAIL ${name}: ${error.stack || error}\n`); }
  });
  process.stdout.write(`Android tests: ${passed} passed, ${failed} failed\n`);
  if (failed) process.exitCode = 1;
}
