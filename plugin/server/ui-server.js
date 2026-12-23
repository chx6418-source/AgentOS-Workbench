// AgentOS 插件 —— 控制台引擎（本地 API 服务）。
//
// 架构与 CetaMesh Desktop 一致：Node 内核（本文件）+ 原生窗口（console-rs/）。
// 本进程只提供 127.0.0.1 JSON API，不渲染任何网页；原生控制台通过
// <数据目录>/console.json（port + token）发现并连接本引擎。
//
// 安全：只绑127.0.0.1；每次启动生成随机token；项目v1用Bearer，旧UI保持查询参数。
// 写操作复用 MCP 同一套 tools 分发与注册表锁——控制台与 N 个 agent 进程并发也安全。
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import process from 'node:process';
import { spawn } from 'node:child_process';
import {PROJECT_API,projectRequest,projectError} from './project-api.js';
import {isReadOnlyTool} from './policy.js';
import { writeJsonAtomic } from './util.js';
import {createRuntimeMonitor} from './runtime-monitor.js';
import {detectCpuPolicy} from './cpu-policy.js';
import {createNetworkAnalysis} from './network-analysis.js';

/** 控制台允许调用的工具白名单（与 MCP 工具一致；破坏性操作仍要求 confirm:true）。 */
const CALLABLE_TOOLS = new Set([
  'agentos_status', 'agentos_backend_list', 'agentos_env_list', 'agentos_env_create',
  'agentos_env_start', 'agentos_env_stop', 'agentos_env_delete', 'agentos_exec',
  'agentos_read_file', 'agentos_write_file', 'agentos_list_files',
  'agentos_snapshot', 'agentos_env_logs', 'agentos_env_attach', 'agentos_app_install', 'agentos_device_screenshot', 'agentos_env_eject_iso',
  'agentos_network_status', 'agentos_network_set', 'agentos_capture_start', 'agentos_capture_stop', 'agentos_capture_list', 'agentos_capture_export', 'agentos_capture_delete', 'agentos_capture_delete_many'
]);

export function openPathInFileExplorer(target, {platform=process.platform, windowsRoot=process.env.SystemRoot, spawnImpl=spawn}={}) {
  const argv = platform === 'win32'
    ? [windowsRoot ? path.win32.join(windowsRoot, 'explorer.exe') : 'explorer.exe', target]
    : platform === 'darwin'
      ? ['open', target]
      : ['xdg-open', target];
  return new Promise(resolve => {
    try {
      // This is an explicitly requested interactive window, not a background helper.
      const child = spawnImpl(argv[0], argv.slice(1), { detached: true, stdio: 'ignore', windowsHide: false, shell: false });
      child.once('error', () => resolve(false));
      child.once('spawn', () => { child.unref(); resolve(true); });
    } catch { resolve(false); }
  });
}

/**
 * 创建控制台引擎。
 * @param {object} deps { tools, registry, catalogLoader, version, runInstaller, registrationStatusImpl, port }
 */
export function createUiServer({ tools, registry, catalogLoader, version = '0.0.0', runInstaller = null, registrationStatusImpl = null,
  setupService = null, installService = null, windows11Service = null, mobileService = null, linuxDesktopService = null, canManage = () => false, setManage = null, port = 0, networkService = null, openPathImpl = openPathInFileExplorer }) {
  const token = crypto.randomBytes(12).toString('hex');
  const consoleFile = path.join(registry.home, 'console.json');
  const runtimeMonitor=createRuntimeMonitor({registry});
  const network=networkService||createNetworkAnalysis({registry});
  let activeToolMutations=0;

  function writeConsoleFile(actualPort) {
    // 原生控制台的发现协议：端口 + token + 引擎 pid（原子写，避免半文件）
    writeJsonAtomic(consoleFile, {
      port: actualPort,
      token,
      pid: process.pid,
      projectApi: PROJECT_API,
      startedAt: new Date().toISOString()
    });
  }

  function sendJson(res, code, value) {
    const body = JSON.stringify(value, null, 2);
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(body);
  }

  async function handleApi(req, res, url, body) {
    const route = `${req.method} ${url.pathname}`;
    if(url.pathname.startsWith('/api/v1/')){
      const result=await projectRequest({method:req.method,pathname:url.pathname,body,tools,canManage,invoke:invokeTool});
      return sendJson(res,result.status,result.body);
    }
    if(route==='POST /api/capture-open'){
      if(!canManage())return sendJson(res,403,{isError:true,code:'APPROVAL_REQUIRED',error:'请先允许本次控制台管理 Guest'});
      const artifact=await network.artifact(JSON.parse(body||'{}'));
      if(!canManage())return sendJson(res,403,{isError:true,code:'APPROVAL_REQUIRED',error:'控制台管理权限已关闭'});
      const opened=await openPathImpl(path.dirname(artifact.file));
      return opened ? sendJson(res,200,{opened:true}) : sendJson(res,503,{isError:true,opened:false,error:'无法启动文件管理器；抓包文件已保存，可通过 MCP 导出'});
    }
    if(route==='GET /api/cpu-options')return sendJson(res,200,await detectCpuPolicy());
    if(route==='GET /api/runtime'){
      const environments=[];const records=registry.list().filter(env=>!env.managedOwner);
      for(let offset=0;offset<records.length;offset+=4){
        const batch=await Promise.allSettled(records.slice(offset,offset+4).map(env=>runtimeMonitor.sample({id:env.id})));
        for(const result of batch)if(result.status==='fulfilled')environments.push(result.value);
      }
      return sendJson(res,200,{environments});
    }
    const jobRunning = () => activeToolMutations>0 || [setupService, installService, windows11Service, mobileService, linuxDesktopService].some(service => service?.status().status === 'running');
    if (['POST /api/windows-install-resume', 'POST /api/linux-desktop-prepare', 'POST /api/linux-desktop-open', 'POST /api/android-sdk', 'POST /api/ios-connection', 'POST /api/windows11-desktop', 'POST /api/windows11-prepare', 'POST /api/windows11-network', 'POST /api/android-prepare', 'POST /api/setup-start', 'POST /api/install-system'].includes(route) && jobRunning()) {
      return sendJson(res, 409, { isError: true, code: 'JOB_BUSY', error: '请等待当前环境准备或安装任务完成' });
    }
    if (route === 'GET /api/overview') {
      return sendJson(res, 200, {
        home: registry.home,
        platform: process.platform,
        version,
        envCount: registry.list().length,
        canManage: canManage(),
        note: 'Linux/容器提供 Guest root；Android 使用设备 shell；iOS 只提供模拟器操作。默认零宿主目录挂载。'
      });
    }
    if (route === 'GET /api/backend_list') {
      const result = await tools.call('agentos_backend_list', {});
      return sendJson(res, result.isError ? 400 : 200, JSON.parse(result.content[0].text));
    }
    if (route === 'GET /api/setup-plan' && setupService) return sendJson(res, 200, await setupService.plan());
    if (route === 'GET /api/windows11-host' && windows11Service) return sendJson(res, 200, await windows11Service.probe());
    if (route === 'POST /api/windows11-desktop' && windows11Service) return sendJson(res, 200, await windows11Service.openDisplay(JSON.parse(body || '{}')));
    if (route === 'POST /api/linux-desktop-prepare' && linuxDesktopService) return sendJson(res, 200, linuxDesktopService.start(JSON.parse(body || '{}')));
    if (route === 'POST /api/linux-desktop-open' && linuxDesktopService) return sendJson(res, 200, await linuxDesktopService.open(JSON.parse(body || '{}')));
    if (route === 'POST /api/windows11-network' && windows11Service) return sendJson(res, 200, await windows11Service.setNetwork(JSON.parse(body || '{}')));
    if (route === 'GET /api/mobile' && mobileService) return sendJson(res, 200, await mobileService.inspect());
    if (route === 'POST /api/android-sdk' && mobileService) return sendJson(res, 200, mobileService.saveAndroid(JSON.parse(body || '{}')));
    if (route === 'POST /api/ios-connection' && mobileService) return sendJson(res, 200, await mobileService.saveIos(JSON.parse(body || '{}')));
    if (route === 'POST /api/windows11-prepare' && windows11Service) {
      if (installService?.status().status === 'running' || setupService?.status().status === 'running' || mobileService?.status().status === 'running') return sendJson(res, 409, { isError: true, code: 'JOB_BUSY', error: '请等待当前准备/安装任务完成' });
      return sendJson(res, 200, windows11Service.start(JSON.parse(body || '{}')));
    }
    if (route === 'POST /api/android-prepare' && mobileService) {
      if (installService?.status().status === 'running' || windows11Service?.status().status === 'running') return sendJson(res, 409, { isError: true, code: 'JOB_BUSY', error: '请等待当前任务完成' });
      return sendJson(res, 200, mobileService.prepareAndroid(JSON.parse(body || '{}')));
    }
    if (route === 'GET /api/jobs') return sendJson(res, 200, {
      setup: setupService?.status() || { status: 'idle' }, install: installService?.status() || { status: 'idle' }, host: windows11Service?.status() || { status: 'idle' }, android: mobileService?.status() || { status: 'idle' }, desktop: linuxDesktopService?.status() || {status:'idle'}
    });
    if (route === 'POST /api/setup-start' && setupService) {
      if (installService?.status().status === 'running') return sendJson(res, 409, { isError: true, error: '系统正在安装，请等待完成' });
      return sendJson(res, 200, setupService.start(JSON.parse(body || '{}')));
    }
    if (route === 'POST /api/install-system' && installService) {
      if (windows11Service?.status().status === 'running' || mobileService?.status().status === 'running') return sendJson(res, 409, { isError: true, code: 'JOB_BUSY', error: '运行环境正在准备' });
      if (setupService?.status().status === 'running') return sendJson(res, 409, { isError: true, error: '后端正在准备，请等待完成' });
      return sendJson(res, 200, installService.start(JSON.parse(body || '{}')));
    }
    if(route==='POST /api/windows-install-resume'&&installService)return sendJson(res,200,installService.resume(JSON.parse(body||'{}')));
    if (route === 'POST /api/cancel-job') {
      const { kind } = JSON.parse(body || '{}');
      const service = kind === 'setup' ? setupService : kind === 'install' ? installService : kind === 'desktop' ? linuxDesktopService : null;
      if (!service) return sendJson(res, 400, { isError: true, error: '未知任务' });
      return sendJson(res, 200, service.cancel());
    }
    if (route === 'POST /api/session-permission' && setManage) {
      const input = JSON.parse(body || '{}');
      if (Object.keys(input).some((key) => !['enable', 'confirm'].includes(key)) || typeof input.enable !== 'boolean' || (input.enable && input.confirm !== true)) {
        return sendJson(res, 400, { isError: true, code: 'APPROVAL_REQUIRED', error: '请确认允许本次控制台管理 Guest' });
      }
      setManage(input.enable);
      return sendJson(res, 200, { canManage: canManage() });
    }
    if (route === 'GET /api/envs') {
      const result = await tools.call('agentos_env_list', {});
      const body = JSON.parse(result.content[0].text);
      // Owner-only local UI may display the chosen installation directory. MCP and managed output stay projected.
      for (const env of body.environments || []) {
        const record = registry.list().find((row) => row.id === env.id);
        if (record?.storageDir) env.installation = record.storageDir;
        if(record?.windowsInstallState)env.windowsInstallState=record.windowsInstallState;
      }
      return sendJson(res, 200, body);
    }
    if (route === 'GET /api/catalog') {
      return sendJson(res, 200, catalogLoader());
    }
    if (route === 'GET /api/settings') {
      const status = registrationStatusImpl ? registrationStatusImpl({}) : { dsh: { registered: false }, claude: { registered: false }, codex: { registered: false } };
      return sendJson(res, 200, {
        home: registry.home,
        version,
        platform: process.platform,
        registrations: status,
        canManage: canManage(),
        defaults: { execTimeoutMs: 600000, memMb: 2048, diskGb: 20 },
        limits: { execTimeoutMaxMs: 870000, writeContentMaxBytes: 8 * 1024 * 1024 }
      });
    }
    if (route === 'POST /api/call') {
      const { tool, args } = JSON.parse(body || '{}');
      if (!CALLABLE_TOOLS.has(tool)) {
        return sendJson(res, 403, { error: `工具不在控制台白名单内：${tool}` });
      }
      try{
        const result = await invokeTool(tool, args || {});
        return sendJson(res, result.isError ? 400 : 200, {
          isError: Boolean(result.isError),
          ...JSON.parse(result.content[0].text)
        });
      }catch(error){if(error.code==='JOB_BUSY')return sendJson(res,409,{isError:true,code:error.code,error:error.message});throw error;}
    }
    if (route === 'POST /api/install-target') {
      if (!runInstaller) return sendJson(res, 500, { error: '安装器不可用' });
      const { target, action, dshHome } = JSON.parse(body || '{}');
      const argv = ['--target', String(target)];
      if (action === 'uninstall') argv.push('--uninstall');
      if (dshHome) argv.push('--dsh-home', String(dshHome));
      const lines = [];
      const originalWrite = process.stdout.write.bind(process.stdout);
      process.stdout.write = (chunk) => { lines.push(String(chunk)); return true; };
      try {
        runInstaller(argv);
        return sendJson(res, 200, { ok: true, output: lines.join('') });
      } catch (error) {
        return sendJson(res, 400, { ok: false, output: lines.join(''), error: error.message });
      } finally {
        process.stdout.write = originalWrite;
      }
    }
    if (route === 'POST /api/open-home') {
      const opened = await openPathInFileExplorer(registry.home);
      return sendJson(res, 200, { opened });
    }
    return sendJson(res, 404, { error: `未知 API：${route}` });
  }

  async function invokeTool(name,args){
    const readOnly=isReadOnlyTool(name,args);
    if(!readOnly&&(activeToolMutations>0||[setupService,installService,windows11Service,mobileService,linuxDesktopService].some(s=>s?.status().status==='running')))
      throw Object.assign(new Error('后台准备或安装仍在进行，请等待完成再修改电脑状态'),{code:'JOB_BUSY'});
    if(!readOnly)activeToolMutations++;
    try{return await tools.call(name,args);}finally{if(!readOnly)activeToolMutations--;}
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const project=url.pathname.startsWith('/api/v1/');
    if (!url.pathname.startsWith('/api/')) {
      // 原生窗口架构：没有网页资源，只有 API
      return sendJson(res, 404, { error: 'AgentOS 引擎只提供本地 API（原生控制台请用 console-rs 的 AgentOSConsole）' });
    }
    if(project&&(req.headers.authorization!==`Bearer ${token}`||url.searchParams.has('t')))
      return sendJson(res,401,projectError('UNAUTHORIZED','Project API requires Authorization: Bearer credentials'));
    if (!project&&url.searchParams.get('t') !== token) {
      return sendJson(res, 401, { error: 'token 不符（请使用 console.json 中记录的连接信息）' });
    }
    if (req.headers.origin!==undefined) return sendJson(res,403,project?projectError('ORIGIN_DENIED','Use the trusted local project backend'): {isError:true,error:'此接口仅供本地程序使用'});
    let raw = '';
    let oversized = false;
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      if (oversized) return;
      if (Buffer.byteLength(raw) + Buffer.byteLength(chunk) > 9 * 1024 * 1024) { oversized = true; raw = ''; return; }
      raw += chunk;
    });
    req.on('end', async () => {
      if (oversized) return sendJson(res,413,project?projectError('REQUEST_TOO_LARGE','Request exceeds 9 MiB'):{isError:true,error:'请求过大'});
      try {
        await handleApi(req, res, url, raw);
      } catch (error) {
        if(project)return sendJson(res,500,projectError('INTERNAL','Project request failed; reconcile before retrying'));
        sendJson(res, error.code ? 400 : 500, { isError: true, code: error.code || 'INTERNAL', error: (error && error.message) || String(error) });
      }
    });
  });

  return {
    token,
    consoleFile,
    /**
     * 监听并写发现文件 console.json。
     */
    listen() {
      return new Promise((resolve) => {
        server.listen(port, '127.0.0.1', () => {
          const actualPort = server.address().port;
          writeConsoleFile(actualPort);
          resolve({ port: actualPort, url: `http://127.0.0.1:${actualPort}`, token });
        });
      });
    },
    close() {
      linuxDesktopService?.close?.();
      return new Promise((resolve) => {
        try { fs.rmSync(consoleFile, { force: true }); } catch { /* 原子清理尽力而为 */ }
        server.close(resolve);
      });
    }
  };
}
