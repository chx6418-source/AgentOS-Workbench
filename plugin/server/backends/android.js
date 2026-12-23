// Android Emulator backend. SDK processes always receive argv, never a host shell.
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fail, quoteGuestPath, run, runOk, which, writeJsonAtomic } from '../util.js';
import {validateDesktopInput} from '../guest-control.js';

const IMAGE_PATTERN = /^system-images;android-[1-9][0-9]{0,2};[a-zA-Z0-9_.-]+;(x86_64|arm64-v8a|x86|armeabi-v7a)$/;
const INSTALL_HINT = '安装官方 Android SDK Command-Line Tools、Platform-Tools、Emulator 和所选 System Image；设置 ANDROID_SDK_ROOT（或 ANDROID_HOME）。Windows 默认 SDK 在 %LOCALAPPDATA%\\Android\\Sdk。SDK 命令行工具还需要兼容的 JDK。https://developer.android.com/studio';
const CAPABILITIES = Object.freeze({ exec: true, files: true, installApp: true, screenshot: true, root: false, snapshots: false, hostMounts: false, transport: 'adb', shellUser: 'shell' });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function systemImageId(value) {
  if (typeof value !== 'string' || !IMAGE_PATTERN.test(value)) throw fail('INVALID_SYSTEM_IMAGE', 'systemImage 必须是明确的 SDK 包 ID，例如 system-images;android-35;google_apis;x86_64');
  return value;
}

function fileExists(file) {
  try { return fs.statSync(file).isFile(); } catch { return false; }
}

function installedImages(sdkRoot) {
  const found = [];
  const base = path.join(sdkRoot, 'system-images');
  const dirs = (directory) => { try { return fs.readdirSync(directory, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch { return []; } };
  for (const api of dirs(base)) for (const tag of dirs(path.join(base, api))) for (const arch of dirs(path.join(base, api, tag))) {
    const id = `system-images;${api};${tag};${arch}`;
    if (IMAGE_PATTERN.test(id) && imageInstalled(sdkRoot, id)) found.push(id);
  }
  return found.sort();
}

function imageInstalled(sdkRoot, id) {
  const dir = path.join(sdkRoot, ...id.split(';'));
  return fileExists(path.join(dir, 'package.xml')) && fileExists(path.join(dir, 'system.img'));
}

function sdkTools({ platform = process.platform, env = process.env, homeDir = os.homedir(), whichImpl = which } = {}) {
  const suffix = platform === 'win32' ? '.exe' : '';
  const scriptSuffix = platform === 'win32' ? '.bat' : '';
  const configured = env.ANDROID_SDK_ROOT || env.ANDROID_HOME;
  const defaults = platform === 'win32'
    ? [env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Android', 'Sdk'), path.join(homeDir, 'AppData', 'Local', 'Android', 'Sdk')]
    : platform === 'darwin' ? [path.join(homeDir, 'Library', 'Android', 'sdk')] : [path.join(homeDir, 'Android', 'Sdk'), path.join(homeDir, 'Android', 'sdk')];
  const pathAdb = !configured && whichImpl('adb');
  const candidates = configured ? [configured] : [...defaults, pathAdb && path.dirname(path.dirname(pathAdb))];
  const sdkRoot = candidates.filter(Boolean).map((dir) => path.resolve(dir)).find((dir) => fs.existsSync(dir));
  if (!sdkRoot) throw fail('ANDROID_SDK_MISSING', `找不到 Android SDK。${INSTALL_HINT}`);
  const commandLine = path.join(sdkRoot, 'cmdline-tools');
  let versions = [];
  try { versions = fs.readdirSync(commandLine).filter((name) => name !== 'latest').sort((a, b) => b.localeCompare(a, undefined, { numeric: true })); } catch { /* handled below */ }
  const toolFile = (name) => [path.join(commandLine, 'latest', 'bin', name + scriptSuffix),
    ...versions.map((version) => path.join(commandLine, version, 'bin', name + scriptSuffix)),
    path.join(sdkRoot, 'tools', 'bin', name + scriptSuffix)].find(fileExists);
  return { sdkRoot, emulator: path.join(sdkRoot, 'emulator', 'emulator' + suffix),
    adb: path.join(sdkRoot, 'platform-tools', 'adb' + suffix), avdmanager: toolFile('avdmanager'), sdkmanager: toolFile('sdkmanager') };
}

// Official Windows SDK wrappers are .bat files. Invoke the Java entry point
// used by those wrappers directly instead of introducing cmd.exe interpolation.
function commandFor(file, name, { platform = process.platform, env = process.env, whichImpl = which } = {}) {
  if (!file || !fileExists(file)) throw fail('ANDROID_TOOLS_MISSING', `缺少 ${name}。${INSTALL_HINT}`);
  if (platform !== 'win32' || !/\.bat$/i.test(file)) return [file];
  const configuredJava = env.JAVA_HOME && path.join(env.JAVA_HOME, 'bin', 'java.exe');
  const java = (configuredJava && fileExists(configuredJava) && configuredJava) || whichImpl('java');
  const classpath = path.resolve(path.dirname(file), '..', 'lib', `${name}-classpath.jar`);
  if (!java || !fileExists(classpath)) throw fail('ANDROID_JAVA_MISSING', `Windows ${name} 需要 JDK（设置 JAVA_HOME 或把 java.exe 加入 PATH）及完整 Command-Line Tools/lib。`);
  const toolsDir = path.resolve(path.dirname(file), '..');
  // SDK wrapper scripts use com.android.sdkmanager.toolsdir; older callers used
  // com.android.sdklib.toolsdir. Set both so reviewed wrapper versions agree.
  return [java, '-Dcom.android.sdkmanager.toolsdir=' + toolsDir, '-Dcom.android.sdklib.toolsdir=' + toolsDir, '-classpath', classpath,
    name === 'avdmanager' ? 'com.android.sdklib.tool.AvdManagerCli' : 'com.android.sdklib.tool.sdkmanager.SdkManagerCli'];
}

function requireRuntime(tools, options) {
  const missing = ['emulator', 'adb', 'avdmanager'].filter((name) => !fileExists(tools[name]));
  if (missing.length) throw fail('ANDROID_TOOLS_MISSING', `Android SDK 缺少 ${missing.join(', ')}。${INSTALL_HINT}`);
  commandFor(tools.avdmanager, 'avdmanager', options);
}

/** Read-only prerequisites probe; SDK tool presence never implies image readiness. */
export async function detectAndroidBackend(options = {}) {
  try {
    const tools = sdkTools(options);
    requireRuntime(tools, options);
    const images = installedImages(tools.sdkRoot);
    if (!images.length) return { available: false, installed: true, code: 'ANDROID_SYSTEM_IMAGE_MISSING', sdkRoot: tools.sdkRoot,
      reason: 'Android SDK 工具已找到，但没有完整的已安装 System Image。', systemImages: [], installHint: INSTALL_HINT };
    const result = await (options.runImpl || run)([tools.emulator, '-version'], { timeoutMs: 15_000 });
    if (result.code !== 0 || result.timedOut || result.missing) return { available: false, installed: true, code: 'ANDROID_RUNTIME_UNAVAILABLE',
      reason: 'Android Emulator 存在但无法执行；检查运行库与 SDK 安装。', sdkRoot: tools.sdkRoot, systemImages: images, installHint: INSTALL_HINT };
    return { available: true, installed: true, binary: tools.emulator, sdkRoot: tools.sdkRoot, systemImages: images,
      version: String(result.stdout || result.stderr || 'Android Emulator').trim().split(/\r?\n/)[0], capabilities: { ...CAPABILITIES }, installHint: null };
  } catch (error) {
    return { available: false, installed: error.code !== 'ANDROID_SDK_MISSING', code: error.code || 'ANDROID_RUNTIME_UNAVAILABLE', reason: error.message, installHint: INSTALL_HINT };
  }
}

/** Explicit opt-in installation service. Merely constructing it cannot download. */
export function createAndroidSetupService(options = {}) {
  return {
    async prepareRuntime({ systemImage, acceptLicenses = false } = {}) {
      const image = systemImageId(systemImage);
      if (acceptLicenses !== true) throw fail('ANDROID_LICENSE_ACCEPTANCE_REQUIRED', '安装 Android SDK 包需要 Owner 明确接受所选包的 Android SDK 许可；未下载或安装。');
      const tools = sdkTools(options);
      const argv = commandFor(tools.sdkmanager, 'sdkmanager', options);
      const packages = ['platform-tools', 'emulator', image];
      const result = await (options.runOkImpl || runOk)([...argv, `--sdk_root=${tools.sdkRoot}`, '--install', ...packages], {
        env: { ...(options.env || process.env), ANDROID_SDK_ROOT: tools.sdkRoot, ANDROID_HOME: tools.sdkRoot },
        input: 'y\n'.repeat(32), timeoutMs: 30 * 60_000
      });
      if (result.code !== 0 || result.timedOut || result.missing) throw fail('ANDROID_SETUP_FAILED', 'Android SDK 包安装未成功；请检查 SDK Manager 输出。');
      const probe = await detectAndroidBackend(options);
      return { ready: probe.available && imageInstalled(tools.sdkRoot, image), packages, sdkRoot: tools.sdkRoot, probe };
    }
  };
}

function rejectSymlinkAncestors(target) {
  let current = path.resolve(target);
  for (;;) {
    try { if (fs.lstatSync(current).isSymbolicLink()) throw fail('ENV_NOT_OWNED', 'Android 私有路径含符号链接或目录联接；拒绝操作'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const parent = path.dirname(current); if (parent === current) break; current = parent;
  }
}

function pathsFor(env, registry) {
  if (!env || typeof env.id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(env.id)) throw fail('INVALID_ENV', 'Android 环境 id 仅允许字母、数字、下划线和连字符（1-64 字符）');
  if (!env.storageDir && !registry?.home) throw fail('INVALID_ENV', 'Android 后端需要 registry.home 或 storageDir');
  const base = path.resolve(env.storageDir ? path.join(env.storageDir, 'android') : path.join(registry.home, 'android', env.id));
  return { base, avdName: `agentos-${env.id}`, avdPath: path.join(base, 'device.avd'), avdHome: path.join(base, 'avd'),
    marker: path.join(base, '.agentos-android.json'), log: path.join(base, 'emulator.log') };
}

function assertNoSymlinksInTree(dir) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (fs.lstatSync(file).isSymbolicLink()) throw fail('ENV_NOT_OWNED', 'Android 数据包含符号链接；拒绝递归删除');
    if (entry.isDirectory()) assertNoSymlinksInTree(file);
  }
}

async function portAvailable(port) {
  return new Promise((resolve) => {
    const server = net.createServer(); server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });
}

function processAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code === 'ESRCH') return false; throw fail('OUTCOME_UNKNOWN', '无法确认 Android Emulator 进程是否已退出'); }
}

export function createAndroidBackend({ registry, platform = process.platform, runImpl = run, runOkImpl = runOk,
  whichImpl = which, spawnDetached, env: hostEnv = process.env, homeDir = os.homedir(), portAvailableImpl = portAvailable,
  processAliveImpl = processAlive, showWindow = true } = {}) {
  const options = { platform, env: hostEnv, homeDir, whichImpl };
  const toolsFor = () => { const tools = sdkTools(options); requireRuntime(tools, options); return tools; };
  const privateEnv = (tools, paths) => ({ ...hostEnv, ANDROID_SDK_ROOT: tools.sdkRoot, ANDROID_HOME: tools.sdkRoot,
    ANDROID_AVD_HOME: paths.avdHome, ANDROID_USER_HOME: paths.base, ANDROID_EMULATOR_HOME: paths.base });
  function proofFor(env, { allowIncomplete = false } = {}) {
    const paths = pathsFor(env, registry); rejectSymlinkAncestors(paths.base);
    let proof;
    try { if (fs.lstatSync(paths.marker).isSymbolicLink()) throw Error('link'); proof = JSON.parse(fs.readFileSync(paths.marker, 'utf8')); }
    catch { throw fail('ENV_NOT_OWNED', '缺少 Android 私有 AVD 归属记录；未操作设备或文件'); }
    if (proof.id !== env.id || proof.avdName !== paths.avdName || proof.avdPath !== paths.avdPath || proof.avdHome !== paths.avdHome ||
      (env.avdName && env.avdName !== paths.avdName) || (env.avdPath && env.avdPath !== paths.avdPath) ||
      (env.avdHome && env.avdHome !== paths.avdHome) || (!allowIncomplete && proof.prepared !== true)) throw fail('ENV_NOT_OWNED', 'Android AVD 归属或路径不匹配；未操作设备或文件');
    if ((proof.emulatorPid !== null && proof.emulatorPid !== undefined && (!Number.isInteger(proof.emulatorPid) || proof.emulatorPid <= 0)) ||
      (proof.prepared !== true && (proof.consolePort || proof.emulatorPid))) throw fail('ENV_NOT_OWNED', 'Android AVD 归属记录中的运行状态无效');
    rejectSymlinkAncestors(paths.avdPath); rejectSymlinkAncestors(paths.avdHome);
    const ini = path.join(paths.avdHome, `${paths.avdName}.ini`);
    if (fileExists(ini)) {
      rejectSymlinkAncestors(ini);
      const match = /^path=(.+)$/m.exec(fs.readFileSync(ini, 'utf8'));
      if (!match || path.resolve(match[1].trim()) !== paths.avdPath) throw fail('ENV_NOT_OWNED', 'AVD 索引指向私有目录之外；拒绝操作');
    } else if (!allowIncomplete) throw fail('ENV_NOT_OWNED', 'AVD 私有索引缺失；拒绝操作');
    if (proof.consolePort !== null && proof.consolePort !== undefined) {
      if (!Number.isInteger(proof.consolePort) || proof.consolePort < 5554 || proof.consolePort > 5584 || proof.consolePort % 2) throw fail('ENV_NOT_OWNED', 'Android 归属记录包含非法 consolePort');
      if ((env.consolePort && env.consolePort !== proof.consolePort) || (env.androidSerial && env.androidSerial !== `emulator-${proof.consolePort}`)) throw fail('ENV_NOT_OWNED', 'Android 设备 serial 归属不匹配');
    } else if (env.androidSerial || env.consolePort) throw fail('ENV_NOT_OWNED', 'Android 设备 serial 没有归属记录');
    return { paths, proof };
  }
  function adbArgs(tools, proof, extra = []) {
    if (!proof.consolePort) throw fail('NOT_RUNNING', 'Android 环境尚未启动');
    return [tools.adb, '-H', '127.0.0.1', '-s', `emulator-${proof.consolePort}`, ...extra];
  }
  async function ownedRunning(env) {
    const { paths, proof } = proofFor(env); const tools = toolsFor();
    if (!proof.consolePort) return { running: false, tools, paths, proof };
    const result = await runImpl(adbArgs(tools, proof, ['emu', 'avd', 'name']), { timeoutMs: 10_000 });
    if (result.code === 0 && !result.timedOut && !result.missing) {
      const name = String(result.stdout).split(/\r?\n/).map((line) => line.trim()).find((line) => line && line !== 'OK');
      if (name !== paths.avdName) throw fail('ENV_NOT_OWNED', 'Android serial 当前属于其它 AVD；拒绝 Guest 命令或关机');
      return { running: true, tools, paths, proof };
    }
    const devices = await runImpl([tools.adb, '-H', '127.0.0.1', 'devices'], { timeoutMs: 10_000 });
    if (devices.code !== 0 || devices.timedOut || devices.missing) throw fail('OUTCOME_UNKNOWN', '无法确认 Android emulator 状态；未假设已停止');
    const serial = `emulator-${proof.consolePort}`;
    if (String(devices.stdout).split(/\r?\n/).some((line) => line.trim().split(/\s+/)[0] === serial)) throw fail('OUTCOME_UNKNOWN', 'Android emulator 仍在线或 offline，但无法核实 AVD 归属；未假设已停止');
    if (proof.emulatorPid && await processAliveImpl(proof.emulatorPid)) throw fail('OUTCOME_UNKNOWN', 'Android Emulator 进程仍在运行，但 ADB 尚不可用；请等待开机或检查启动日志');
    return { running: false, tools, paths, proof };
  }
  async function waitOwned(env, waitMs) {
    const deadline = Date.now() + waitMs;
    do {
      try {
        const state = await ownedRunning(env);
        if (state.running) {
          const ready = await runImpl(adbArgs(state.tools, state.proof, ['shell', '-T', 'getprop sys.boot_completed']), { timeoutMs: Math.min(5000, Math.max(1000, waitMs)) });
          if (ready.code === 0 && String(ready.stdout).trim() === '1') return true;
        }
      } catch (error) { if (error.code !== 'OUTCOME_UNKNOWN') throw error; }
      if (Date.now() >= deadline) return false;
      await sleep(Math.min(500, deadline - Date.now()));
    } while (Date.now() < deadline);
    return false;
  }
  return {
    id: 'android', capabilities: { ...CAPABILITIES },
    async validateCreate({ systemImage, deviceType = 'pixel_6', memMb = 2048 } = {}) {
      const image = systemImageId(systemImage);
      if (!Number.isInteger(memMb) || memMb < 1024 || memMb > 8192) throw fail('RESOURCE_LIMIT', 'Android 内存必须为 1024–8192 MB');
      if (typeof deviceType !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/.test(deviceType)) throw fail('INVALID_DEVICE_TYPE', '请选择有效 Android 设备型号');
      const tools = toolsFor();
      if (!imageInstalled(tools.sdkRoot, image)) throw fail('ANDROID_SYSTEM_IMAGE_MISSING', `所选 System Image 尚未安装：${image}`);
    },
    artifactPaths(env) { const p = pathsFor(env, registry); return { avdName: p.avdName, avdPath: p.avdPath, avdHome: p.avdHome, serialLog: p.log }; },
    async prepare(env, { systemImage, deviceType = 'pixel_6', storageDir } = {}) {
      if (storageDir && env.storageDir && path.resolve(storageDir) !== path.resolve(env.storageDir)) throw fail('INVALID_ENV', 'prepare storageDir 必须与环境记录一致');
      if (storageDir) env.storageDir = path.resolve(storageDir);
      const paths = pathsFor(env, registry);
      const image = systemImageId(systemImage);
      if (typeof deviceType !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/.test(deviceType)) throw fail('INVALID_DEVICE_TYPE', 'deviceType 必须是 SDK avdmanager 的设备 ID，例如 pixel_6');
      const tools = toolsFor();
      if (!imageInstalled(tools.sdkRoot, image)) throw fail('ANDROID_SYSTEM_IMAGE_MISSING', `所选 System Image 尚未安装：${image}。先通过 SDK Manager 安装所选包；prepare 不会自动下载或接受许可。`);
      rejectSymlinkAncestors(paths.base);
      if (fs.existsSync(paths.base)) {
        if (fs.readdirSync(paths.base).length) {
          proofFor(env, { allowIncomplete: true });
          throw fail('ENV_EXISTS', 'Android 私有目录已准备或包含未完成创建的数据；请先检查或删除该环境');
        }
      }
      fs.mkdirSync(paths.avdHome, { recursive: true, mode: 0o700 });
      const proof = { id: env.id, avdName: paths.avdName, avdPath: paths.avdPath, avdHome: paths.avdHome, consolePort: null, systemImage: image, prepared: false };
      writeJsonAtomic(paths.marker, proof);
      const argv = [...commandFor(tools.avdmanager, 'avdmanager', options), 'create', 'avd', '-n', paths.avdName, '-k', image, '-p', paths.avdPath, '-d', deviceType];
      const result = await runOkImpl(argv, { timeoutMs: 120_000, input: 'no\n', env: privateEnv(tools, paths) });
      const configFile = path.join(paths.avdPath, 'config.ini');
      if (result.code !== 0 || result.timedOut || result.missing || !fileExists(configFile)) throw fail('ANDROID_AVD_CREATE_FAILED', 'Android AVD 未成功创建；私有目录已保留以便检查');
      // Some avdmanager versions write <build>/<temp> placeholders when -p is used.
      // Normalize the identity before exposing the AVD to ownership checks.
      const configText = fs.readFileSync(configFile, 'utf8');
      const normalizedConfig = configText.replace(/^avd\.id\s*=.*$/m, 'avd.id = ' + paths.avdName)
        .replace(/^avd\.name\s*=.*$/m, 'avd.name = ' + paths.avdName);
      if (normalizedConfig !== configText) fs.writeFileSync(configFile, normalizedConfig);
      proof.prepared = true; writeJsonAtomic(paths.marker, proof);
      proofFor(env);
      return { avdName: paths.avdName, avdPath: paths.avdPath, avdHome: paths.avdHome, serialLog: paths.log, systemImage: image, deviceType, capabilities: { ...CAPABILITIES } };
    },
    async start(env, { waitMs = 0 } = {}) {
      if (!Number.isFinite(waitMs) || waitMs < 0 || waitMs > 600_000) throw fail('INVALID_TIMEOUT', 'Android waitMs 必须在 0..600000 之间');
      const memory = env.memMb ?? 2048;
      const cpus=env.smp??2;
      if(!Number.isInteger(cpus)||cpus<1||cpus>32)throw fail('RESOURCE_LIMIT','Android CPU 核数必须为1–32');
      if (!Number.isInteger(memory) || memory < 1024 || memory > 8192) throw fail('RESOURCE_LIMIT', 'Android 内存必须为 1024–8192 MB');
      if (typeof spawnDetached !== 'function') throw fail('INVALID_BACKEND', 'Android 后端需要 spawnDetached');
      const current = await ownedRunning(env);
      if (current.running) return { status: 'running', androidSerial: `emulator-${current.proof.consolePort}`, consolePort: current.proof.consolePort, alreadyRunning: true, adbReady: waitMs > 0 ? await waitOwned(env, waitMs) : undefined };
      const { paths, proof, tools } = current;
      const startIndex = crypto.createHash('sha256').update(env.id).digest().readUInt16BE(0) % 16;
      let port = null;
      for (let offset = 0; offset < 16; offset++) {
        const candidate = 5554 + ((startIndex + offset) % 16) * 2;
        if (await portAvailableImpl(candidate) && await portAvailableImpl(candidate + 1)) { port = candidate; break; }
      }
      if (port === null) throw fail('ANDROID_PORT_UNAVAILABLE', 'Android Emulator 的 5554..5585 本地端口已占用；未操作其它设备');
      const accel = await runImpl([tools.emulator, '-accel-check'], { timeoutMs: 15_000 });
      let acceleration = accel.code === 0 && !accel.timedOut ? 'auto' : 'off';
      const previousProof = structuredClone(proof);
      const previousSerial = env.androidSerial, previousPort = env.consolePort;
      let spawnReturned = false;
      proof.consolePort = port; writeJsonAtomic(paths.marker, proof);
      env.consolePort = port; env.androidSerial = `emulator-${port}`;
      async function launch(mode) {
        const argv = [tools.emulator, '-avd', paths.avdName, '-port', String(port), '-accel', mode, '-gpu', 'swiftshader',
          '-memory', String(memory), '-cores', String(cpus), '-no-snapshot', '-no-audio', '-no-boot-anim'];
        if (!showWindow) argv.push('-no-window');
        const childEnv = privateEnv(tools, paths);
        // Recent SDK versions require this explicit opt-in for unsupported TCG.
        if (mode === 'off') childEnv.ANDROID_I_WANT_MY_TCG = 'yes';
        const child = spawnDetached(argv, { cwd: paths.base, env: childEnv, stderrFile: paths.log, visible: Boolean(showWindow) });
        spawnReturned = true;
        if (!child?.pid || typeof child.once !== 'function') throw Error('invalid emulator process');
        proof.emulatorPid = child.pid; writeJsonAtomic(paths.marker, proof);
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, 300);
          child.once('error', (error) => { clearTimeout(timer); reject(error); });
          child.once('exit', (code) => {
            clearTimeout(timer);
            reject(Object.assign(Error(`emulator exited (${code})`), { androidEarlyExit: true }));
          });
        });
        return child;
      }
      let child;
      try {
        try { child = await launch(acceleration); }
        catch (error) {
          if (acceleration !== 'auto' || !error.androidEarlyExit) throw error;
          acceleration = 'off'; child = await launch(acceleration);
        }
      } catch (error) {
        // A synchronous failure before the launcher returns cannot leave a known child.
        // Once a child has been returned, retain the record for reconciliation.
        if (!spawnReturned) {
          writeJsonAtomic(paths.marker, previousProof);
          env.consolePort = previousPort; env.androidSerial = previousSerial;
        }
        throw fail('ANDROID_START_FAILED', `Android Emulator 启动失败：${error.message}。请检查 ${paths.log}`); }
      const result = { status: 'running', pid: child.pid, androidSerial: env.androidSerial, consolePort: port, accel: acceleration, capabilities: { ...CAPABILITIES } };
      if (waitMs > 0) { result.adbReady = await waitOwned(env, waitMs); if (!result.adbReady) result.note = 'Emulator 进程已启动，但 Android 开机或 ADB 尚未就绪；稍后重试。'; }
      return result;
    },
    async isRunning(env) { return (await ownedRunning(env)).running; },
    async stop(env) {
      const state = await ownedRunning(env); if (!state.running) return { status: 'stopped' };
      const result = await runImpl(adbArgs(state.tools, state.proof, ['emu', 'kill']), { timeoutMs: 30_000 });
      if (result.code !== 0 || result.timedOut || result.missing) throw fail('OUTCOME_UNKNOWN', 'Android Emulator 停止结果不明；未结束共享 ADB 服务');
      const deadline = Date.now() + 15_000;
      do {
        try { if (!await this.isRunning(env)) return { status: 'stopped' }; }
        catch (error) { if (error.code !== 'OUTCOME_UNKNOWN') throw error; }
        await sleep(250);
      } while (Date.now() < deadline);
      throw fail('OUTCOME_UNKNOWN', 'Android Emulator 收到停止请求但尚未确认退出');
    },
    async enableRoot(env){
      const state=await ownedRunning(env);if(!state.running)throw fail('NOT_RUNNING','Android 环境未运行');
      const result=await runImpl(adbArgs(state.tools,state.proof,['root']),{timeoutMs:30000});
      if(result.code!==0||result.timedOut||/cannot run as root|production builds/i.test(result.stdout+' '+result.stderr))throw fail('UNSUPPORTED_PRIVILEGE','此 Android 系统镜像不支持 adb root；请使用可调试的 AOSP/Google APIs 镜像');
      await runImpl(adbArgs(state.tools,state.proof,['wait-for-device']),{timeoutMs:30000});
      const current=await ownedRunning(env);if(!current.running)throw fail('OUTCOME_UNKNOWN','ADB 重启后尚未确认原设备');
      const identity=await this.exec(env,'id -u',{timeoutMs:10000});
      if(identity.code!==0||identity.stdout.trim()!=='0')throw fail('UNSUPPORTED_PRIVILEGE','Android 未返回 root 身份，未执行提权命令');
      return {root:true};
    },
    async desktopInput(env,input){
      validateDesktopInput(input);
      if(input.action==='click'&&input.button&&input.button!=='left')throw fail('UNSUPPORTED_INPUT','Android 触摸输入不支持右键或中键');
      let command;
      if(input.action==='click')command=`input tap ${input.x} ${input.y}`;
      else if(input.action==='key'){
        const keys={ret:66,esc:111,backspace:67,tab:61,spc:62,home:3,up:19,down:20,left:21,right:22,delete:112};
        if(!Object.hasOwn(keys,input.key))throw fail('UNSUPPORTED_INPUT','Android 当前支持单个导航/编辑键，不支持此组合键');
        command=`input keyevent ${keys[input.key]}`;
      }else if(input.action==='text'){
        if(/[^\x20-\x7e]/.test(input.text)||input.text.includes('%'))throw fail('UNSUPPORTED_INPUT','Android input text 只支持不含 % 的 ASCII 文本；Unicode 输入需要设备输入法自动化');
        command='input text '+quoteGuestPath(input.text.replaceAll(' ','%s'));
      }else throw fail('UNSUPPORTED_INPUT','Android 当前使用点击、按键或文本输入；不支持该鼠标操作');
      const result=await this.exec(env,command,{timeoutMs:30000});if(result.code!==0)throw fail('DESKTOP_INPUT_FAILED','Android 未确认输入');return {action:input.action,sent:true};
    },
    async exec(env, command, { timeoutMs = 600_000, input = null } = {}) {
      if (typeof command !== 'string' || !command.trim() || command.includes('\0')) throw fail('INVALID_COMMAND', 'Android Guest command 不能为空或含 NUL');
      if (!Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > 3_600_000) throw fail('INVALID_TIMEOUT', 'Android timeoutMs 必须在 1..3600000 之间');
      const state = await ownedRunning(env); if (!state.running) throw fail('NOT_RUNNING', 'Android 环境未运行');
      const result = await runImpl(adbArgs(state.tools, state.proof, ['shell', '-T', command]), { timeoutMs, input });
      if (result.missing) throw fail('ANDROID_TOOLS_MISSING', 'ADB 不可用');
      if (result.timedOut) throw fail('EXEC_TIMEOUT', `Android Guest 命令超时（${timeoutMs}ms），命令可能已产生效果`);
      return { code: result.code, stdout: result.stdout, stderr: result.stderr };
    },
    async installApp(env, { appPath } = {}) {
      if (typeof appPath !== 'string' || appPath.includes('\0') || !path.isAbsolute(appPath) ||
        /^[\\/]{2}/.test(appPath) || path.extname(appPath).toLowerCase() !== '.apk' || !fileExists(appPath)) {
        throw fail('INVALID_APP_PATH', 'appPath 必须是宿主上已存在的本地 APK 文件绝对路径');
      }
      try { fs.accessSync(appPath, fs.constants.R_OK); }
      catch { throw fail('INVALID_APP_PATH', '无法读取指定的本地 APK 文件'); }
      const state = await ownedRunning(env); if (!state.running) throw fail('NOT_RUNNING', 'Android 环境未运行');
      const result = await runImpl(adbArgs(state.tools, state.proof, ['install', '-r', appPath]), { timeoutMs: 300_000 });
      if (result.code !== 0 || result.timedOut || result.missing) throw fail('APP_INSTALL_FAILED', 'Android APK 安装未成功或结果不明；请检查设备及 APK 兼容性');
      return { installed: true, appPath, stdout: String(result.stdout || '').slice(0, 2000) };
    },
    async screenshot(env) {
      const state = await ownedRunning(env); if (!state.running) throw fail('NOT_RUNNING', 'Android 环境未运行');
      const result = await runImpl(adbArgs(state.tools, state.proof, ['exec-out', 'screencap', '-p']), { timeoutMs: 30_000, encoding: 'base64' });
      if (result.code !== 0 || result.timedOut || result.missing) throw fail('SCREENSHOT_FAILED', 'Android 屏幕截图失败；请确认设备已开机');
      const data = String(result.stdout || '').trim();
      const maximumBytes = 300 * 1024;
      if (data.length > Math.ceil(maximumBytes / 3) * 4) throw fail('SCREENSHOT_TOO_LARGE', 'Android PNG 截图超过 300 KiB 返回上限');
      if (!data || data.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) throw fail('INVALID_SCREENSHOT', 'Android 截图未返回有效的 PNG 编码');
      const bytes = Buffer.from(data, 'base64');
      if (bytes.length > maximumBytes) throw fail('SCREENSHOT_TOO_LARGE', 'Android PNG 截图超过 300 KiB 返回上限');
      if (bytes.length < 8 || bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' || bytes.toString('base64') !== data) throw fail('INVALID_SCREENSHOT', 'Android 截图未返回有效的 PNG 数据');
      return { mimeType: 'image/png', data, bytes: bytes.length };
    },
    async readFile(env, filePath) {
      const result = await this.exec(env, `cat -- ${quoteGuestPath(filePath)}`, { timeoutMs: 120_000 });
      if (result.code !== 0) throw fail('FILE_READ_FAILED', `Android Guest 文件读取失败：${String(result.stderr).slice(0, 200)}`);
      return result.stdout;
    },
    async writeFile(env, filePath, content) {
      const result = await this.exec(env, `cat > ${quoteGuestPath(filePath)}`, { timeoutMs: 300_000, input: String(content) });
      if (result.code !== 0) throw fail('FILE_WRITE_FAILED', `Android Guest 文件写入失败：${String(result.stderr).slice(0, 200)}`);
      return { path: filePath, bytes: Buffer.byteLength(String(content)) };
    },
    async listFiles(env, dirPath = '.') {
      const result = await this.exec(env, `ls -la -- ${quoteGuestPath(dirPath)}`, { timeoutMs: 60_000 });
      if (result.code !== 0) throw fail('LIST_FAILED', `Android Guest 目录读取失败：${String(result.stderr).slice(0, 200)}`);
      return result.stdout;
    },
    readBootLog(env) { const { paths } = proofFor(env, { allowIncomplete: true }); try { return fs.readFileSync(paths.log, 'utf8').slice(-1200); } catch { return ''; } },
    async delete(env) {
      const { paths } = proofFor(env, { allowIncomplete: true });
      assertNoSymlinksInTree(paths.avdPath); assertNoSymlinksInTree(paths.avdHome);
      const proof = JSON.parse(fs.readFileSync(paths.marker, 'utf8'));
      if (proof.prepared && await this.isRunning(env)) await this.stop(env);
      // Never ask global avdmanager to delete by name: private data/index only.
      fs.rmSync(paths.avdPath, { recursive: true, force: true });
      fs.rmSync(path.join(paths.avdHome, `${paths.avdName}.ini`), { force: true });
      try { fs.rmdirSync(paths.avdHome); } catch { /* user-added files survive */ }
      if (fileExists(paths.log)) { rejectSymlinkAncestors(paths.log); fs.unlinkSync(paths.log); }
      fs.unlinkSync(paths.marker);
      try { fs.rmdirSync(paths.base); } catch { /* user-added files survive */ }
      return { deleted: true };
    }
  };
}
