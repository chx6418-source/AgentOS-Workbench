import assert from 'node:assert/strict';

export async function runSetupTests(test) {
  await test('guided mouse: USB absolute tablet replaces relative pointer input', async () => {
    const { buildQemuArgs } = await import('../server/backends/qemu.js');
    const argv = buildQemuArgs({ env: { kind: 'guided', diskFile: 'disk.qcow2', serialLog: 'serial.log', pidFile: 'vm.pid', sshPort: 23456 }, qemuBin: 'qemu', accel: 'tcg', display: true });
    assert.ok(argv.includes('qemu-xhci,id=agentos-usb'));
    assert.ok(argv.includes('usb-tablet,bus=agentos-usb.0'));
    assert.equal(argv[argv.indexOf('-display') + 1], 'gtk,gl=off,grab-on-hover=off');
  });
  await test('guided QEMU: failed hardware acceleration retries TCG with the installation window intact', async () => {
    const { EventEmitter } = await import('node:events'); const { createQemuBackend } = await import('../server/backends/qemu.js');
    const fs=await import('node:fs'),os=await import('node:os'),path=await import('node:path');
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'agentos-guided-boot-'));const diskFile=path.join(root,'test.qcow2'),isoFile=path.join(root,'test.iso');fs.writeFileSync(diskFile,'owned disk');fs.writeFileSync(isoFile,'installer');
    const calls = [];
    const backend = createQemuBackend({ registry: {}, whichImpl: (s) => s, spawnDetached(argv, options) {
      calls.push({ argv, options }); const child = new EventEmitter(); child.pid = 424242;
      if (calls.length === 1) queueMicrotask(() => child.emit('exit', 1));
      return child;
    } });
    const result = await backend.start({ kind: 'guided', storageDir: root, diskFile, isoFile, serialLog: path.join(root,'test.log'), pidFile: path.join(root,'test.pid'), sshPort: 23456 });
    assert.equal(result.status, 'running'); assert.equal(result.accel, 'tcg');
    assert.equal(calls.length, 2);
    assert.equal(calls[1].argv[calls[1].argv.indexOf('-display') + 1], 'gtk,gl=off,grab-on-hover=off');
    assert.equal(calls[1].options.cwd, root);
    assert.equal(calls[1].options.visible, true, 'guided installation window must not be hidden');
    if (process.platform === 'win32') assert.match(calls[1].argv[0], /x86_64w/);
  });
  await test('install failure: active stage becomes failed and later stages are skipped', async () => {
    const { createInstallService } = await import('../server/setup.js');
    const service = createInstallService({ canManage: () => true, detectImpl: async () => ({ qemu: { available: true } }),
      catalogLoader: () => ({ entries: [{ id: 'windows', backend: 'qemu', kind: 'guided' }] }),
      tools: { async call(name) {
        const value = name === 'agentos_env_create' ? { env: { id: 'existing-disk' } } : { error: 'accel failed', code: 'QEMU_START_FAILED' };
        return { content: [{ text: JSON.stringify(value) }], ...(name === 'agentos_env_create' ? {} : { isError: true }) };
      } } });
    service.start({ catalogId: 'windows', isoPath: 'D:/Windows.iso', confirm: true }); await service.wait();
    const job = service.status(); assert.equal(job.status, 'error');
    assert.deepEqual(job.steps.map((s) => s.state), ['ready', 'error', 'skipped']);
    assert.equal(job.environmentId, 'existing-disk');
    assert.equal(job.steps[1].message, 'accel failed');
  });
  await test('runtime: detached startup stderr is preserved for failed QEMU diagnostics', async () => {
    const fs = await import('node:fs'); const path = await import('node:path'); const os = await import('node:os');
    const { defaultSpawnDetached } = await import('../server/runtime.js');
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'agentos-stderr-')), 'startup.log');
    const child = defaultSpawnDetached([process.execPath, '-e', 'process.stderr.write("acceleration unavailable");process.exit(1)'], { stderrFile: file });
    child.ref();
    await new Promise((resolve, reject) => { child.once('exit', resolve); child.once('error', reject); });
    assert.equal(fs.readFileSync(file, 'utf8'), 'acceleration unavailable');
  });
  await test('partial prepare: failed key generation remains cleanable without deleting unrelated files', async () => {
    const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path'); const crypto = await import('node:crypto');
    const { createTools } = await import('../server/tools.js'); const { createRegistry } = await import('../server/registry.js');
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agentos-partial-prepare-')); const registry = createRegistry({ home }); registry.init();
    const image = 'fake-image'; const digest = crypto.createHash('sha256').update(image).digest('hex');
    const tools = createTools({ registry, catalog: { entries: [{ id: 'test-image', backend: 'qemu', kind: 'cloud', source: { url: `data:text/plain,${image}`, checksumUrl: `data:text/plain,${digest}%20%20test-image.qcow2`, format: 'qcow2' } }] },
      detectImpl: async () => ({}), whichImpl: (s) => s, spawnDetached() {}, runImpl: async () => ({ code: 0, stdout: '' }),
      runOkImpl: async (argv) => { if (argv[0] === 'qemu-img') { fs.writeFileSync(argv.at(-2), 'owned-disk'); return { code: 0 }; } throw new Error('simulated keygen failure'); } });
    const failed = await tools.call('agentos_env_create', { backend: 'qemu', catalogId: 'test-image', installDir: path.join(home, 'computers') });
    assert.equal(failed.isError, true);
    const env = registry.list()[0]; assert.equal(env.status, 'error');
    const disk = path.join(env.storageDir, 'disks', `${env.id}.qcow2`);
    assert.equal(fs.existsSync(disk), true);
    fs.writeFileSync(path.join(env.storageDir, 'keep.txt'), 'unrelated');
    const deleted = await tools.call('agentos_env_delete', { id: env.id, confirm: true });
    assert.notEqual(deleted.isError, true);
    assert.equal(fs.existsSync(disk), false);
    assert.equal(fs.readFileSync(path.join(env.storageDir, 'keep.txt'), 'utf8'), 'unrelated');
  });
  await test('QEMU: custom storage runtime uses relative paths and its own working directory', async () => {
    const path = await import('node:path'); const { buildQemuArgs } = await import('../server/backends/qemu.js');
    const root = path.resolve('自定义安装位置 My Systems');
    const env = { storageDir: root, diskFile: path.join(root, 'disks', 'ubuntu.qcow2'), seedFile: path.join(root, 'disks', 'seed.iso'), serialLog: path.join(root, 'logs', 'serial.log'), pidFile: path.join(root, 'disks', 'ubuntu.pid'), sshPort: 23456 };
    const argv = buildQemuArgs({ env, qemuBin: 'qemu', accel: 'tcg' });
    assert.equal(argv[argv.indexOf('-pidfile') + 1], path.join('disks', 'ubuntu.pid'));
    assert.equal(argv.join(' ').includes(root), false);
  });
  await test('custom storage: ownership mismatch blocks deletion before any file is touched', async () => {
    const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
    const { createQemuBackend } = await import('../server/backends/qemu.js');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentos-storage-delete-'));
    const disk = path.join(root, 'preserve.qcow2'); fs.writeFileSync(disk, 'preserve');
    fs.writeFileSync(path.join(root, '.agentos-owned.json'), '{"id":"another-env"}');
    const backend = createQemuBackend({ registry: {}, spawnDetached() {} }); backend.isRunning = async () => false;
    await assert.rejects(() => backend.delete({ id: 'owned-env', storageDir: root, diskFile: disk }), (e) => e.code === 'ENV_NOT_OWNED');
    assert.equal(fs.readFileSync(disk, 'utf8'), 'preserve');
  });
  await test('install job: custom location and local image reach only the selected QEMU create', async () => {
    const { createInstallService } = await import('../server/setup.js');
    const calls = [];
    const service = createInstallService({ canManage: () => true,
      detectImpl: async () => ({ qemu: { available: true } }),
      catalogLoader: () => ({ entries: [{ id: 'local-ubuntu', backend: 'qemu', kind: 'cloud' }] }),
      tools: { async call(name, args) { calls.push({ name, args }); return { content: [{ text: JSON.stringify(name === 'agentos_env_create' ? { env: { id: 'local-env' } } : name === 'agentos_env_start' ? { result: { sshReady: true } } : { code: 0 }) }] }; } } });
    service.start({ catalogId: 'local-ubuntu', installDir: 'D:/My Systems', imagePath: 'D:/Downloads/Ubuntu.img', confirm: true }); await service.wait();
    assert.equal(service.status().status, 'ready');
    assert.equal(calls[0].args.installDir, 'D:/My Systems'); assert.equal(calls[0].args.imagePath, 'D:/Downloads/Ubuntu.img');
    assert.equal(calls[1].args.installDir, undefined);
  });
  await test('setup: fresh detection reconciles an old attention job without rerunning installers', async () => {
    const { createSetupService } = await import('../server/setup.js');
    let ready = false; let commands = 0;
    const service = createSetupService({ platform: 'win32', whichImpl: (s) => s,
      detectImpl: async () => ({ docker: { available: ready }, qemu: { available: true }, wsl: { available: true } }),
      runImpl: async () => { commands++; return { code: 0 }; } });
    const plan = await service.plan(); service.start({ planId: plan.id, selected: ['docker'], confirm: true }); await service.wait();
    assert.equal(service.status().status, 'attention');
    ready = true; await service.plan();
    assert.equal(service.status().status, 'ready');
    assert.equal(service.status().steps[0].state, 'ready');
    assert.equal(commands, 1);
  });
  await test('storage: a custom parent creates exclusive owned directories and preserves unrelated files', async () => {
    const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
    const { createInstallStorage } = await import('../server/storage.js');
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'agentos 安装位置 '));
    fs.writeFileSync(path.join(parent, 'keep.txt'), 'keep');
    const storage = createInstallStorage(parent, 'ubuntu-test');
    assert.equal(storage.root, path.join(parent, 'ubuntu-test'));
    for (const key of ['images', 'disks', 'keys', 'logs']) assert.equal(fs.statSync(storage.paths[key]).isDirectory(), true);
    assert.throws(() => createInstallStorage(parent, 'ubuntu-test'), (e) => e.code === 'INSTALL_DIR_EXISTS');
    assert.throws(() => createInstallStorage('relative/path', 'ubuntu-other'), (e) => e.code === 'INVALID_INSTALL_DIR');
    assert.throws(() => createInstallStorage(parent, '../escape'), (e) => e.code === 'INVALID_INSTALL_DIR');
    assert.equal(fs.readFileSync(path.join(parent, 'keep.txt'), 'utf8'), 'keep');
  });
  await test('local cloud image: official hash is enforced without changing the original', async () => {
    const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path'); const crypto = await import('node:crypto');
    const { copyVerifiedCloudImage } = await import('../server/storage.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentos-local-image-'));
    const original = path.join(dir, 'local copy.qcow2'); fs.writeFileSync(original, 'official-image');
    const digest = crypto.createHash('sha256').update('official-image').digest('hex');
    const source = { url: 'https://official.example/upstream.img', checksumUrl: `data:text/plain,${digest}%20%20upstream.img`, algorithm: 'sha256' };
    const dest = path.join(dir, 'private.qcow2');
    await copyVerifiedCloudImage(original, dest, source);
    assert.equal(fs.readFileSync(dest, 'utf8'), 'official-image');
    fs.writeFileSync(original, 'bad-image');
    await assert.rejects(() => copyVerifiedCloudImage(original, path.join(dir, 'invalid.qcow2'), source), (e) => e.code === 'CHECKSUM_MISMATCH');
    assert.equal(fs.readFileSync(original, 'utf8'), 'bad-image');
    assert.equal(fs.existsSync(path.join(dir, 'invalid.qcow2')), false);
  });
  await test('QEMU: prepare keeps disk seed key and logs beneath selected storage', async () => {
    const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
    const { createQemuBackend } = await import('../server/backends/qemu.js');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentos-prepare-location-'));
    const storageDir = path.join(root, 'selected');
    const calls = [];
    const backend = createQemuBackend({ registry: { home: root, paths: { disks: root, logs: root } }, spawnDetached() {}, whichImpl: (s) => s,
      runOkImpl: async (argv) => { calls.push(argv); if (argv[0] === 'ssh-keygen') { fs.mkdirSync(path.dirname(argv.at(-1)), { recursive: true }); fs.writeFileSync(argv.at(-1) + '.pub', 'ssh-ed25519 FAKE'); } return { code: 0 }; } });
    const prepared = await backend.prepare({ id: 'custom-location', storageDir });
    for (const key of ['diskFile', 'seedFile', 'keyFile', 'serialLog', 'pidFile']) assert.ok(prepared[key].startsWith(storageDir + path.sep), key);
    assert.ok(calls[0].at(-2).startsWith(storageDir + path.sep));
  });
  await test('QEMU: cloud stop flushes and shuts down Guest before reporting stopped', async () => {
    const { createQemuBackend } = await import('../server/backends/qemu.js');
    const backend = createQemuBackend({ registry: {}, spawnDetached() {} });
    const calls = [];
    backend.exec = async (_env, command) => { calls.push(command); return { code: 255 }; };
    backend.isRunning = async () => { calls.push('probe'); return false; };
    assert.deepEqual(await backend.stop({ kind: 'cloud', pid: 12345 }), { status: 'stopped' });
    assert.deepEqual(calls, ['sync && poweroff', 'probe']);
  });
  await test('WSL: default distro marker is excluded from the resource name', async () => {
    const { parseDistroList } = await import('../server/backends/wsl2.js');
    assert.deepEqual(parseDistroList('  NAME  STATE  VERSION\r\n* agentos-first  Stopped  2\r\n  Ubuntu  Running  2\r\n'), ['agentos-first', 'Ubuntu']);
  });
  await test('runtime: Windows UTF-16 status output preserves readable Unicode', async () => {
    const { run } = await import('../server/util.js');
    const result = await run([process.execPath, '-e', 'process.stdout.write(Buffer.from("WSL 版本: 3.0.1.0","utf16le"))'], { encoding: 'utf16le', timeoutMs: 5000 });
    assert.equal(result.code, 0);
    assert.equal(result.stdout, 'WSL 版本: 3.0.1.0');
  });
  await test('ISO9660: independent Windows tar reader discovers the actual NoCloud files', async () => {
    if (process.platform !== 'win32') return;
    const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
    const { spawnSync } = await import('node:child_process');
    const { buildSeedIso } = await import('../server/backends/iso9660.js');
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'agentos-iso-reader-')), 'seed.iso');
    fs.writeFileSync(file, buildSeedIso({ files: [{ name: 'user-data', content: '#cloud-config\n' }, { name: 'meta-data', content: 'instance-id: test\n' }] }));
    const result = spawnSync('tar.exe', ['-tf', file], { encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /user-data/);
    assert.match(result.stdout, /meta-data/);
  });
  await test('download: official checksum name is the source filename, not the local cache alias', async () => {
    const http = await import('node:http'); const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
    const crypto = await import('node:crypto'); const { downloadToFile } = await import('../server/util.js');
    const image = 'verified-official-image';
    const digest = crypto.createHash('sha256').update(image).digest('hex');
    let imageRequests = 0;
    const server = http.createServer((req, res) => {
      if (req.url === '/SHA256SUMS') res.end(`${digest}  upstream.img\n`);
      else { imageRequests++; res.end(image); }
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const dest = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'agentos-image-name-')), 'cache-alias.qcow2');
    try {
      await downloadToFile(`${base}/upstream.img`, dest, { checksumUrl: `${base}/SHA256SUMS` });
      assert.equal(fs.readFileSync(dest, 'utf8'), image);
      await downloadToFile(`${base}/upstream.img`, dest, { checksumUrl: `${base}/SHA256SUMS` });
      assert.equal(imageRequests, 1, 'a complete officially verified cache must not download again');
      await assert.rejects(() => downloadToFile(`${base}/upstream.img`, dest, { checksumUrl: `${base}/SHA256SUMS`, expectedSize: 9999, retries: 0 }), (e) => e.code === 'SIZE_MISMATCH');
    } finally { await new Promise((resolve) => server.close(resolve)); }
  });

  await test('download: configured proxy reaches source and checksum without direct DNS', async () => {
    const http = await import('node:http'); const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
    const net = await import('node:net');
    const crypto = await import('node:crypto'); const { spawn } = await import('node:child_process');
    if (typeof http.setGlobalProxyFromEnv !== 'function') return;
    const image = 'verified-through-proxy'; const requests = [];
    const digest = crypto.createHash('sha256').update(image).digest('hex');
    const server = http.createServer((req, res) => { requests.push(req.url); res.end(req.url.endsWith('/SHA256SUMS') ? `${digest}  upstream.img\n` : image); });
    server.on('connect', (req, client, head) => {
      if (req.url !== 'agentos-download.invalid:80') { client.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }
      const upstream = net.connect(server.address().port, '127.0.0.1', () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) upstream.write(head);
        client.pipe(upstream); upstream.pipe(client);
      });
      client.on('error', () => upstream.destroy()); upstream.on('error', () => client.destroy());
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const proxy = `http://127.0.0.1:${server.address().port}`;
    const dest = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'agentos-proxy-')), 'cache-alias.qcow2');
    const entry = new URL('../server/util.js', import.meta.url).href;
    const code = `import {downloadToFile} from ${JSON.stringify(entry)};await downloadToFile('http://agentos-download.invalid/upstream.img',${JSON.stringify(dest)},{checksumUrl:'http://agentos-download.invalid/SHA256SUMS',retries:0});`;
    try {
      const child = spawn(process.execPath, ['--input-type=module', '-e', code], { windowsHide: true,
        env: { ...process.env, HTTP_PROXY: proxy, http_proxy: proxy, HTTPS_PROXY: proxy, https_proxy: proxy, NO_PROXY: '', no_proxy: '' }, stdio: ['ignore', 'ignore', 'pipe'] });
      let error = ''; child.stderr.on('data', (chunk) => { error += chunk; });
      const timeout = setTimeout(() => { error += 'proxy fixture timeout'; child.kill(); }, 10000);
      const exit = await new Promise((resolve, reject) => { child.once('exit', resolve); child.once('error', reject); });
      clearTimeout(timeout);
      assert.equal(exit, 0, error);
      assert.equal(fs.readFileSync(dest, 'utf8'), image);
      assert.deepEqual(requests.map((url) => new URL(url, 'http://agentos-download.invalid').pathname), ['/upstream.img', '/SHA256SUMS']);
    } finally { await new Promise((resolve) => server.close(resolve)); }
  });
  await test('Docker: credential helper is resolvable after installation without changing global PATH', async () => {
    const path = await import('node:path');
    const { createDockerBackend } = await import('../server/backends/docker.js');
    const binary = path.join(path.parse(process.cwd()).root, 'docker-new-install', 'docker.exe');
    const originalPath = process.env.PATH;
    const calls = [];
    const backend = createDockerBackend({ whichImpl: () => binary,
      runOkImpl: async (argv, opts) => { calls.push({ argv, opts }); return { code: 0, stdout: '' }; } });
    await backend.create({ id: 'credential-helper-check' }, { image: 'ubuntu:24.04' });
    assert.equal(calls.length, 2);
    for (const call of calls) {
      assert.ok(call.opts.env, 'Docker child needs its helper directory in PATH');
      const key = Object.keys(call.opts.env).find((name) => name.toLowerCase() === 'path');
      assert.equal(call.opts.env[key].split(path.delimiter)[0], path.dirname(binary));
    }
    assert.equal(process.env.PATH, originalPath);
  });
  await test('QEMU: new OpenSSH paths are used by key generation and Guest connections', async () => {
    const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
    const { createRegistry } = await import('../server/registry.js');
    const { createQemuBackend } = await import('../server/backends/qemu.js');
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agentos-new-ssh-'));
    const registry = createRegistry({ home }); registry.init();
    const calls = [];
    const backend = createQemuBackend({ registry, spawnDetached() {},
      whichImpl: (name) => name === 'ssh' || name === 'ssh-keygen' ? `C:/Windows/System32/OpenSSH/${name}.exe` : name,
      runOkImpl: async (argv) => {
        calls.push(argv);
        if (argv[0].endsWith('/ssh-keygen.exe')) {
          fs.writeFileSync(`${argv.at(-1)}.pub`, 'ssh-ed25519 FAKE test');
        }
        return { code: 0, stdout: '' };
      }, runImpl: async (argv) => { calls.push(argv); return { code: 0, stdout: '', stderr: '' }; } });
    const prepared = await backend.prepare({ id: 'new-ssh-path' });
    await backend.exec({ ...prepared, kind: 'cloud', sshPort: 12345 }, 'true');
    assert.equal(calls.some((a) => a[0] === 'C:/Windows/System32/OpenSSH/ssh-keygen.exe'), true);
    assert.equal(calls.at(-1)[0], 'C:/Windows/System32/OpenSSH/ssh.exe');
  });
  await test('setup: Windows features request UAC through a fixed elevated command', async () => {
    const { createSetupService } = await import('../server/setup.js');
    let installed = false;
    const commands = [];
    const service = createSetupService({ platform: 'win32',
      whichImpl: (s) => ['ssh', 'ssh-keygen'].includes(s) ? (installed ? `C:/Windows/System32/OpenSSH/${s}.exe` : null) : s,
      detectImpl: async () => ({ qemu: { available: true }, docker: { available: true }, wsl: { available: true } }),
      runImpl: async (argv) => { commands.push(argv); installed = true; return { code: 0 }; } });
    const plan = await service.plan();
    assert.equal(plan.steps.find((s) => s.id === 'ssh').elevation, true);
    service.start({ planId: plan.id, selected: ['ssh'], confirm: true });
    await service.wait();
    assert.equal(commands.length, 1);
    assert.equal(commands[0][0], 'powershell.exe');
    assert.match(commands[0].at(-1), /Start-Process.*-Verb RunAs.*-WindowStyle Hidden/);
    assert.equal(service.status().status, 'ready');
  });

  await test('setup: cancellation stops subsequent components and keeps the current installer outcome', async () => {
    const { createSetupService } = await import('../server/setup.js');
    let finish;
    let calls = 0;
    const service = createSetupService({ platform: 'win32', whichImpl: (s) => s,
      detectImpl: async () => ({ qemu: { available: false }, docker: { available: false }, wsl: { available: true } }),
      runImpl: () => { calls++; return new Promise((resolve) => { finish = resolve; }); } });
    const plan = await service.plan();
    service.start({ planId: plan.id, selected: ['qemu', 'docker'], confirm: true });
    service.cancel(); finish({ code: 0 }); await service.wait();
    assert.equal(calls, 1);
    assert.equal(service.status().status, 'cancelled');
    assert.equal(service.status().steps[0].state, 'attention', 'installer completed but the fake backend is still unavailable; retain that outcome');
    assert.equal(service.status().steps[1].state, 'skipped', 'cancelled work is no longer queued');
  });
  await test('console API: backend detection and session permission stay local and require confirmation', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const { createUiServer } = await import('../server/ui-server.js');
    const { createUnmanagedPolicy } = await import('../server/policy.js');
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agentos-setup-api-'));
    let permission = false;
    const server = createUiServer({ registry: { home, list: () => [], get: () => null }, catalogLoader: () => ({ entries: [] }),
      canManage: () => permission, setManage: (value) => { permission = value; },
      installService: { status: () => ({ status: 'running' }) },
      tools: { async call() { return { content: [{ text: '{"qemu":{"available":true}}' }] }; } } });
    const info = await server.listen();
    const url = (route) => `${info.url}/api/${route}?t=${server.token}`;
    const post = (body) => fetch(url('session-permission'), { method: 'POST', body: JSON.stringify(body) });
    try {
      assert.equal((await (await fetch(url('backend_list'))).json()).qemu.available, true);
      assert.deepEqual((await (await fetch(url('runtime'))).json()).environments, []);
      const blocked = await fetch(url('call'), { method: 'POST', body: '{"tool":"agentos_env_stop","args":{"id":"installing-env"}}' });
      assert.equal(blocked.status, 409);
      assert.equal((await blocked.json()).code, 'JOB_BUSY');
      assert.equal((await post({ enable: true })).status, 400);
      assert.equal(permission, false);
      assert.equal((await post({ enable: true, confirm: true })).status, 200);
      assert.equal((await (await fetch(url('overview'))).json()).canManage, true);
      assert.throws(() => createUnmanagedPolicy().check('agentos_exec'), (e) => e.code === 'UNMANAGED_ROOT_DISABLED');
      assert.equal((await fetch(url('session-permission'), { method: 'POST', headers: { Origin: 'https://untrusted.example' }, body: '{"enable":true,"confirm":true}' })).status, 403);
      assert.equal((await post({ enable: false })).status, 200);
      assert.equal(permission, false);
    } finally { await server.close(); }
  });
  // Import inside each test so missing implementation is reported as a test failure.
  await test('setup: inspection never installs and approval is bound to the preview', async () => {
    const { createSetupService } = await import('../server/setup.js');
    const calls = [];
    const service = createSetupService({ platform: 'win32', whichImpl: (s) => s,
      detectImpl: async () => ({ wsl: { available: true }, docker: { available: false, installed: true }, qemu: { available: false } }),
      runImpl: async (args) => { calls.push(args); return { code: 0 }; } });
    const plan = await service.plan();
    assert.equal(calls.length, 0);
    assert.equal(plan.steps.find((s) => s.id === 'docker').state, 'attention');
    assert.equal(plan.steps.find((s) => s.id === 'wsl').state, 'ready');
    assert.match(plan.steps.find((s) => s.id === 'qemu').command.join(' '), /--id SoftwareFreedomConservancy.QEMU --exact/);
    assert.throws(() => service.start({ planId: plan.id, selected: ['qemu'], confirm: false }), (e) => e.code === 'APPROVAL_REQUIRED');
    assert.throws(() => service.start({ planId: 'forged', selected: ['qemu'], confirm: true }), (e) => e.code === 'PLAN_EXPIRED');
    assert.equal(calls.length, 0);
  });

  await test('setup: installer exit zero is not readiness and a plan cannot be replayed', async () => {
    const { createSetupService } = await import('../server/setup.js');
    let resolveInstall;
    const service = createSetupService({ platform: 'win32', whichImpl: (s) => s,
      detectImpl: async () => ({ wsl: { available: true }, docker: { available: true }, qemu: { available: false } }),
      runImpl: () => new Promise((resolve) => { resolveInstall = resolve; }) });
    const plan = await service.plan();
    const job = service.start({ planId: plan.id, selected: ['qemu'], confirm: true });
    assert.equal(job.status, 'running');
    assert.throws(() => service.start({ planId: plan.id, selected: ['qemu'], confirm: true }));
    resolveInstall({ code: 0, stdout: '' });
    await service.wait();
    assert.equal(service.status().status, 'attention');
    assert.equal(service.status().steps[0].state, 'attention');
  });

  await test('setup: only previewed fixed backend IDs can be installed', async () => {
    const { createSetupService } = await import('../server/setup.js');
    let mutations = 0;
    const service = createSetupService({ platform: 'win32', whichImpl: () => null,
      detectImpl: async () => ({}), runImpl: async () => { mutations++; } });
    const plan = await service.plan();
    assert.throws(() => service.start({ planId: plan.id, selected: ['evil'], confirm: true }));
    assert.throws(() => service.start({ planId: plan.id, selected: ['qemu'], confirm: true }), (e) => e.code === 'PREREQUISITE_MISSING');
    assert.equal(mutations, 0);
  });

  await test('install job: local permission required and Guest is probed before ready', async () => {
    const { createInstallService } = await import('../server/setup.js');
    let permission = false;
    const calls = [];
    const result = (body) => ({ content: [{ text: JSON.stringify(body) }] });
    const service = createInstallService({ canManage: () => permission,
      catalogLoader: () => ({ entries: [{ id: 'ubuntu', backend: 'qemu', kind: 'cloud', source: { url: 'https://official/image', checksumUrl: 'https://official/SHA256SUMS' } }] }),
      detectImpl: async () => ({ qemu: { available: true } }),
      tools: { async call(name, args) { calls.push({ name, args });
        if (name === 'agentos_env_create') return result({ env: { id: 'real-env' } });
        if (name === 'agentos_env_start') return result({ result: { sshReady: false } });
        return result({ code: 0 });
      } } });
    assert.throws(() => service.start({ catalogId: 'ubuntu', confirm: true }), (e) => e.code === 'UNMANAGED_ROOT_DISABLED');
    permission = true;
    service.start({ catalogId: 'ubuntu', confirm: true });
    await service.wait();
    assert.equal(service.status().environmentId, 'real-env');
    assert.equal(service.status().status, 'attention');
    assert.equal(calls.some((c) => c.name === 'agentos_exec'), false);
    assert.throws(() => service.start({ catalogId: 'ubuntu', confirm: true, hostPath: '/evil' }));
  });

  await test('install job: create then start then verify Docker with real returned ID', async () => {
    const { createInstallService } = await import('../server/setup.js');
    const names = [];
    const service = createInstallService({ canManage: () => true,
      catalogLoader: () => ({ entries: [{ id: 'ubuntu', backend: 'docker' }] }),
      detectImpl: async () => ({ docker: { available: true } }),
      tools: { async call(name, args) { names.push(name);
        if (name !== 'agentos_env_create') assert.equal(args.id, 'docker-real');
        return { content: [{ text: JSON.stringify(name === 'agentos_env_create' ? { env: { id: 'docker-real' } } : { code: 0 }) }] };
      } } });
    service.start({ catalogId: 'ubuntu', confirm: true, memMb: 2048, diskGb: 20 });
    await service.wait();
    assert.deepEqual(names, ['agentos_env_create', 'agentos_env_start', 'agentos_exec']);
    assert.equal(service.status().status, 'ready');
  });
}
