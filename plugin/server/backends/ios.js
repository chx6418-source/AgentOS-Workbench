// iOS Simulator is an Apple developer tool on a Mac, not a root Guest OS.
// Only the fixed simctl operations below are permitted. No remote shell inputs.
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fail, readJsonFile, writeJsonAtomic, withLock, run, runOk, which, quoteGuestPath } from '../util.js';

export const IOS_REQUIREMENTS = '需要Mac、Xcode、已安装iOS运行时及SSH连接';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RUNTIME_RE = /^com\.apple\.CoreSimulator\.SimRuntime\.iOS-[0-9-]+$/;
const DEVICE_RE = /^com\.apple\.CoreSimulator\.SimDeviceType\.[A-Za-z0-9.-]+$/;
const MAX_SCREENSHOT_BYTES = 300 * 1024;
const MAX_RESPONSE_BYTES = 450 * 1024;
const invalidConnection = () => fail('INVALID_IOS_CONNECTION', 'iOS SSH 配置无效：请使用有效主机、用户、端口及已存在的私钥文件和 known_hosts 文件；不接受密码或密钥内容');

function filePath(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || /[\x00-\x1f"$%]/.test(value)) throw invalidConnection();
  try { if (!fs.statSync(value).isFile()) throw invalidConnection(); }
  catch { throw invalidConnection(); }
  return path.resolve(value);
}

function validated(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).some((key) => !['mode', 'host', 'user', 'port', 'privateKeyPath', 'knownHostsPath'].includes(key))) throw invalidConnection();
  const { host, user } = input; const port = input.port === undefined ? 22 : input.port;
  const hostname = typeof host === 'string' && host.length <= 253 && /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(host) && !host.includes('..');
  if (input.mode !== 'ssh' || (!hostname && !(typeof host === 'string' && net.isIP(host)))
    || typeof user !== 'string' || !/^[A-Za-z_][A-Za-z0-9._-]{0,63}$/.test(user)
    || !Number.isInteger(port) || port < 1 || port > 65535) throw invalidConnection();
  return { mode: 'ssh', host, user, port, privateKeyPath: filePath(input.privateKeyPath), knownHostsPath: filePath(input.knownHostsPath) };
}

/** Configure only from an authenticated local Owner surface, never from MCP args. */
export function createIosConnectionService({ registry, canManage = () => false } = {}) {
  const file = path.join(registry.home, 'ios-connection.json');
  function load() {
    let record;
    try { record = readJsonFile(file); }
    catch (error) { if (error.code === 'NOT_FOUND') return null; throw fail('IOS_CONFIG_CORRUPT', 'iOS 连接配置无法读取；请 Owner 重新配置'); }
    try {
      const { connectionId, version, ...fields } = record;
      if (version !== 1 || !UUID_RE.test(connectionId)) throw invalidConnection();
      const config = validated(fields);
      const knownHostsHash = crypto.createHash('sha256').update(fs.readFileSync(config.knownHostsPath)).digest('hex');
      const fingerprint = crypto.createHash('sha256').update(JSON.stringify({ connectionId, ...config, knownHostsHash })).digest('hex');
      return { ...config, connectionId, fingerprint };
    } catch { throw fail('IOS_CONFIG_CORRUPT', 'iOS 连接配置或认证文件已失效；请 Owner 检查配置'); }
  }
  function status() {
    const config = load();
    return config ? { configured: true, mode: 'ssh', connectionId: config.connectionId, host: config.host, user: config.user, port: config.port, hasPrivateKey: true, strictHostKeyChecking: true }
      : { configured: false, reason: IOS_REQUIREMENTS };
  }
  return {
    load, status,
    async save(input) {
      if (canManage() !== true) throw fail('OWNER_REQUIRED', '只有本机 Owner 可以配置 iOS SSH 连接');
      const config = validated(input);
      await withLock(file + '.lock', () => {
        let previous;
        try { previous = load(); } catch { /* Owner can repair an invalid config by replacing it. */ }
        const unchanged = previous && Object.entries(config).every(([key, value]) => previous[key] === value);
        writeJsonAtomic(file, { version: 1, connectionId: unchanged ? previous.connectionId : crypto.randomUUID(), ...config });
      });
      return status();
    }
  };
}

// This exact program is the ONLY remote executable payload. User values travel
// as JSON stdin and enter subprocess argv, never Python source or shell source.
const REMOTE_PROGRAM = String.raw`
import sys,json,subprocess,re,os,tempfile,base64
def reject(code):
    print(json.dumps({'ok':False,'errorCode':code})); sys.exit(0)
def sim(args):
    p=subprocess.run(['/usr/bin/xcrun','simctl']+args,stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=110)
    if p.returncode: reject('IOS_SIMCTL_FAILED')
    if len(p.stdout)>450*1024: reject('IOS_OUTPUT_LIMIT')
    return p.stdout
try:
    if sys.platform!='darwin': reject('IOS_MAC_REQUIRED')
    req=json.loads(sys.stdin.read(16385))
    a=req.get('action')
    result={'ok':True}
    if a=='list':
        result.update(json.loads(sim(['list','--json'])))
    elif a=='create':
        name=req.get('name',''); runtime=req.get('runtimeId',''); device=req.get('deviceTypeId','')
        if not re.fullmatch(r'CetaMesh-[a-z0-9._-]{1,64}-[0-9a-f]{16}',name): reject('INVALID_ENV')
        if not re.fullmatch(r'com\.apple\.CoreSimulator\.SimRuntime\.iOS-[0-9-]+',runtime): reject('IOS_RUNTIME_UNAVAILABLE')
        if not re.fullmatch(r'com\.apple\.CoreSimulator\.SimDeviceType\.[A-Za-z0-9.-]+',device): reject('IOS_RUNTIME_UNAVAILABLE')
        result['udid']=sim(['create',name,device,runtime]).decode().strip()
    elif a in ('start','stop','delete','install','screenshot'):
        udid=req.get('udid',''); name=req.get('name','')
        if not re.fullmatch(r'[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}',udid): reject('ENV_NOT_OWNED')
        inventory=json.loads(sim(['list','--json']))
        found=[d for runtime,ds in inventory.get('devices',{}).items() if re.fullmatch(r'com\.apple\.CoreSimulator\.SimRuntime\.iOS-[0-9-]+',runtime) for d in ds if d.get('udid')==udid and d.get('name')==name]
        if len(found)!=1 or not name.startswith('CetaMesh-'): reject('ENV_NOT_OWNED')
        if a=='start':
            if found[0].get('state')!='Booted': sim(['boot',udid])
            sim(['bootstatus',udid,'-b'])
        elif a=='stop':
            if found[0].get('state')!='Shutdown': sim(['shutdown',udid])
        elif a=='delete': sim(['delete',udid])
        elif a=='install':
            app=req.get('appPath','')
            if not isinstance(app,str) or not app.startswith('/') or not app.endswith('.app') or '..' in app.split('/') or any(ord(c)<32 for c in app): reject('INVALID_APP_PATH')
            if found[0].get('state')!='Booted': reject('IOS_NOT_RUNNING')
            sim(['install',udid,app])
        else:
            if found[0].get('state')!='Booted': reject('IOS_NOT_RUNNING')
            with tempfile.TemporaryDirectory(prefix='cetamesh-ios-') as folder:
                target=os.path.join(folder,'screen.png')
                sim(['io',udid,'screenshot','--type=png',target])
                if os.path.getsize(target)>300*1024: reject('IOS_SCREENSHOT_LIMIT')
                with open(target,'rb') as image: result.update({'data':base64.b64encode(image.read(300*1024+1)).decode(),'mimeType':'image/png'})
    else: reject('IOS_UNSUPPORTED')
    output=json.dumps(result)
    if len(output.encode())>450*1024: reject('IOS_OUTPUT_LIMIT')
    print(output)
except Exception:
    reject('IOS_REMOTE_FAILED')
`;
const REMOTE_COMMAND = '/usr/bin/python3 -c ' + quoteGuestPath(`exec(__import__("base64").b64decode("${Buffer.from(REMOTE_PROGRAM).toString('base64')}"))`);

function sshArguments(binary, config, platform) {
  // -F discards user config ProxyCommand/LocalCommand/IdentityAgent overrides.
  // Options containing paths are explicitly quoted for OpenSSH's config parser.
  const configPath = (p) => '"' + p.replace(/\\/g, '/') + '"';
  return [binary, '-F', platform === 'win32' ? 'NUL' : '/dev/null', '-T',
    '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'IdentitiesOnly=yes',
    '-o', 'PasswordAuthentication=no', '-o', 'KbdInteractiveAuthentication=no',
    '-o', 'ClearAllForwardings=yes', '-o', 'PermitLocalCommand=no',
    '-o', 'ProxyCommand=none', '-o', 'ProxyJump=none', '-o', 'IdentityAgent=none',
    '-o', 'GlobalKnownHostsFile=none', '-o', 'UpdateHostKeys=no',
    '-o', `UserKnownHostsFile=${configPath(config.knownHostsPath)}`, '-o', 'ConnectTimeout=10',
    '-i', config.privateKeyPath, '-p', String(config.port), '-l', config.user, '--', config.host, REMOTE_COMMAND];
}

export function createIosBackend({ registry, platform = process.platform, runImpl = run, runOkImpl = runOk, whichImpl = which,
  connectionService = createIosConnectionService({ registry }) } = {}) {
  // runOk includes raw stderr in errors; deliberately use run and redact here.
  void runOkImpl;
  function connection() {
    const config = connectionService.load();
    if (!config) throw fail('IOS_NOT_CONFIGURED', IOS_REQUIREMENTS);
    return config;
  }
  async function invoke(config, request) {
    const binary = whichImpl('ssh');
    if (!binary) throw fail('TOOL_MISSING', '需要安装 OpenSSH 客户端；' + IOS_REQUIREMENTS);
    let result;
    try { result = await runImpl(sshArguments(binary, config, platform), { input: JSON.stringify(request), timeoutMs: request.action === 'start' ? 240_000 : 120_000 }); }
    catch { throw fail('IOS_CONNECTION_FAILED', 'iOS SSH 连接失败；请检查连接、认证文件和已验证的主机密钥'); }
    if (result.code !== 0 || result.timedOut) throw fail('IOS_CONNECTION_FAILED', 'iOS SSH 连接失败或超时；请检查连接、认证文件和已验证的主机密钥');
    if (Buffer.byteLength(result.stdout || '') > MAX_RESPONSE_BYTES) throw fail('IOS_OUTPUT_LIMIT', 'iOS 返回数据超出限制');
    let data;
    try { data = JSON.parse(result.stdout); } catch { throw fail('IOS_PROTOCOL_ERROR', 'Mac 返回了无效响应；请检查 Xcode 与 Python 3'); }
    if (!data || data.ok !== true) {
      const allowed = ['ENV_NOT_OWNED', 'IOS_MAC_REQUIRED', 'IOS_SIMCTL_FAILED', 'IOS_OUTPUT_LIMIT', 'IOS_SCREENSHOT_LIMIT', 'IOS_NOT_RUNNING', 'INVALID_APP_PATH', 'IOS_RUNTIME_UNAVAILABLE', 'IOS_REMOTE_FAILED'];
      const code = allowed.includes(data?.errorCode) ? data.errorCode : 'IOS_REMOTE_FAILED';
      throw fail(code, code === 'ENV_NOT_OWNED' ? '远程模拟器归属校验失败' : `iOS 操作失败（${code}）；${IOS_REQUIREMENTS}`);
    }
    return data;
  }
  async function inventory(config) {
    const data = await invoke(config, { action: 'list' });
    if (!Array.isArray(data.runtimes) || !Array.isArray(data.devicetypes) || !data.devices || typeof data.devices !== 'object' || Array.isArray(data.devices)) throw fail('IOS_PROTOCOL_ERROR', 'Mac 返回的 Simulator 列表无效');
    const runtimes = data.runtimes.filter((r) => RUNTIME_RE.test(r.identifier) && r.isAvailable === true);
    const devices = Object.entries(data.devices).filter(([runtimeId]) => RUNTIME_RE.test(runtimeId)).flatMap(([runtimeId, rows]) => Array.isArray(rows) ? rows.map((d) => ({ udid: d.udid, name: d.name, state: d.state, isAvailable: d.isAvailable, runtimeId })) : []);
    const deviceTypes = data.devicetypes.filter((d) => DEVICE_RE.test(d.identifier) && ['iPhone', 'iPad', 'iPod touch'].includes(d.productFamily)).map((d) => ({ identifier: d.identifier, name: d.name, productFamily: d.productFamily }));
    return { available: runtimes.length > 0, ...(runtimes.length ? {} : { reason: IOS_REQUIREMENTS }), runtimes: runtimes.map((r) => ({ identifier: r.identifier, name: r.name, version: r.version, isAvailable: true })), deviceTypes, devices };
  }
  async function owned(env) {
    const config = connection(); let record;
    try { record = registry.get(env.id); } catch { throw fail('ENV_NOT_OWNED', '未登记的 iOS 环境'); }
    const ios = record.ios;
    if (record.backend !== 'ios' || !ios || !env.ios || !UUID_RE.test(ios.udid) || !/^CetaMesh-[a-z0-9._-]{1,64}-[0-9a-f]{16}$/.test(ios.name)
      || ios.createdBy !== 'cetamesh-simctl-create' || ios.connectionId !== config.connectionId || ios.connectionFingerprint !== config.fingerprint
      || ['udid', 'name', 'connectionId', 'connectionFingerprint'].some((key) => ios[key] !== env.ios[key])) throw fail('ENV_NOT_OWNED', 'iOS 模拟器不属于当前登记环境或连接已改变');
    const list = await inventory(config); const device = list.devices.find((d) => d.udid === ios.udid && d.name === ios.name && d.runtimeId === ios.runtimeId);
    if (!device) throw fail('ENV_NOT_OWNED', '远程 iOS 模拟器归属不匹配；不会操作已有用户模拟器');
    return { config, ios, device };
  }
  async function operation(env, action, extra = {}) {
    const { config, ios, device } = await owned(env);
    if (['install', 'screenshot'].includes(action) && device.state !== 'Booted') throw fail('IOS_NOT_RUNNING', '请先启动 iOS 模拟器');
    return invoke(config, { action, udid: ios.udid, name: ios.name, ...extra });
  }
  const unsupported = async () => { throw fail('IOS_UNSUPPORTED', 'iOS Simulator 不提供通用 exec、文件或快照操作；这些操作可能越过模拟器执行到 Mac 宿主'); };
  return {
    id: 'ios',
    async validateCreate({ runtimeId, deviceTypeId } = {}) {
      const list = await inventory(connection());
      if (!RUNTIME_RE.test(runtimeId) || !list.runtimes.some((r) => r.identifier === runtimeId) || !list.deviceTypes.some((d) => d.identifier === deviceTypeId)) throw fail('IOS_RUNTIME_UNAVAILABLE', '请选择 Mac 上已安装可用的 iOS 运行时与设备类型');
    },
    async listDevices() { const config = connectionService.load(); return config ? inventory(config) : { available: false, reason: IOS_REQUIREMENTS, runtimes: [], deviceTypes: [], devices: [] }; },
    async prepare(env, { runtimeId, deviceTypeId } = {}) {
      const config = connection();
      if (!env || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(env.id) || env.backend !== 'ios') throw fail('INVALID_ENV', 'iOS prepare 需要未绑定模拟器的新登记环境');
      let record;
      try { record = registry.get(env.id); } catch { throw fail('INVALID_ENV', 'iOS prepare 需要已登记环境'); }
      if (record.backend !== 'ios' || record.ios) throw fail('INVALID_ENV', 'iOS prepare 需要未绑定模拟器的新登记环境');
      const list = await inventory(config);
      if (!RUNTIME_RE.test(runtimeId) || !list.runtimes.some((r) => r.identifier === runtimeId) || !list.deviceTypes.some((d) => d.identifier === deviceTypeId)) throw fail('IOS_RUNTIME_UNAVAILABLE', '请选择 Mac 上已安装可用的 iOS 运行时与设备类型；' + IOS_REQUIREMENTS);
      const name = `CetaMesh-${env.id}-${crypto.randomBytes(8).toString('hex')}`;
      const result = await invoke(config, { action: 'create', name, runtimeId, deviceTypeId });
      if (!UUID_RE.test(result.udid)) throw fail('IOS_PROTOCOL_ERROR', 'Mac 未返回有效的新模拟器 UDID；不会尝试清理未知设备');
      const patch = { ios: { udid: result.udid, name, runtimeId, deviceTypeId, connectionId: config.connectionId, connectionFingerprint: config.fingerprint, createdBy: 'cetamesh-simctl-create' }, status: 'stopped' };
      // Persist proof immediately so a later start failure remains cleanable.
      await registry.update(env.id, patch);
      return patch;
    },
    async start(env) { await operation(env, 'start'); return { status: 'running' }; },
    async stop(env) { await operation(env, 'stop'); return { status: 'stopped' }; },
    async delete(env) { await operation(env, 'delete'); return { deleted: true }; },
    async status(env) { const { device, ios } = await owned(env); return { status: device.state === 'Booted' ? 'running' : device.state === 'Shutdown' ? 'stopped' : 'transitioning', state: device.state, udid: ios.udid }; },
    async isRunning(env) { return (await this.status(env)).status === 'running'; },
    async installApp(env, { appPath } = {}) {
      if (typeof appPath !== 'string' || appPath.length > 4096 || !appPath.startsWith('/') || !appPath.endsWith('.app') || appPath.split('/').includes('..') || /[\x00-\x1f]/.test(appPath)) throw fail('INVALID_APP_PATH', '请选择远程 Mac 上已编译的绝对 .app 路径');
      await operation(env, 'install', { appPath }); return { installed: true };
    },
    async screenshot(env) {
      const image = await operation(env, 'screenshot');
      if (image.mimeType !== 'image/png' || typeof image.data !== 'string' || image.data.length > Math.ceil(MAX_SCREENSHOT_BYTES / 3) * 4 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(image.data)) throw fail('IOS_SCREENSHOT_LIMIT', '截图无效或超过 300 KiB 限制');
      const png = Buffer.from(image.data, 'base64');
      if (png.length < 8 || png.length > MAX_SCREENSHOT_BYTES || !png.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) throw fail('IOS_PROTOCOL_ERROR', 'Mac 返回的截图不是有效 PNG');
      return { mimeType: 'image/png', data: image.data, bytes: png.length };
    },
    exec: unsupported, readFile: unsupported, writeFile: unsupported, listFiles: unsupported,
    snapshot: unsupported, restore: unsupported, listSnapshots: unsupported
  };
}
