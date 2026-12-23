// AgentOS 插件 —— MCP 工具层（agent 的实际操作面）。
//
// "无限制"语义：agentos_exec 在沙箱环境内以 root 执行任意命令，没有能力审批、
// 没有命令白名单 —— 宿主的安全边界是 VM/容器隔离 + 默认零宿主挂载，
// 不在工具层假装限制（假装的限制只会让 agent 卡壳）。
//
// 破坏性操作（env_delete）必须 confirm:true；所有进程执行走 argv 数组。
import path from 'node:path';

import { downloadToFile, fail, runOk } from './util.js';
import { createWslBackend } from './backends/wsl2.js';
import { createDockerBackend } from './backends/docker.js';
import { createQemuBackend } from './backends/qemu.js';
import { createInstallStorage, copyVerifiedCloudImage, validateInstallParent } from './storage.js';
import { createAndroidBackend } from './backends/android.js';
import { createIosBackend } from './backends/ios.js';
import { androidEnvironment } from './mobile.js';
import {describeGuestControl,elevatedGuest,validateDesktopInput} from './guest-control.js';
import {detectCpuPolicy,validateCpuChoice} from './cpu-policy.js';
import {createRuntimeMonitor} from './runtime-monitor.js';
import {createWindows11Runtime} from './windows11.js';
import {createNetworkAnalysis} from './network-analysis.js';

const EXEC_TIMEOUT_DEFAULT = 600_000;
const EXEC_TIMEOUT_MAX = 870_000; // DSH 侧 toolCallTimeoutMs=900000，留余量
const WRITE_CONTENT_MAX = 8 * 1024 * 1024;

const ENV_DESC = '环境 id（agentos_env_list 返回）';
const PRIVILEGED = {type:'boolean',description:'true 使用经验证的 Guest 管理员/root 权限，所有 MCP 客户端通用；默认使用日常账户，不改变桌面登录账户'};

function schema(properties, required = []) {
  return { type: 'object', properties, required };
}

export const TOOL_DEFINITIONS = [
  {
    name: 'agentos_status',
    description: 'AgentOS 总览：数据目录、宿主平台、三后端可用性概要、环境数量。',
    inputSchema: schema({})
  },
  {
    name: 'agentos_backend_list',
    description: '逐项探测 WSL2 / Docker / QEMU 后端：可用性、版本、缺失时的平台对应安装指引。',
    inputSchema: schema({})
  },
  {
    name: 'agentos_env_list',
    description: '列出所有 AgentOS 环境及其状态。',
    inputSchema: schema({})
  },
  {
    name: 'agentos_env_create',
    description: [
      '创建沙箱环境（不打包 OS，按需从官方源获取）：',
      '- backend=wsl：distro 用 agentos_status/后端列表给出或用户指定；未安装时可 installDistro:true 代跑 wsl --install -d <distro>',
      '- backend=docker：image 如 ubuntu:24.04，或 catalogId 取镜像目录条目',
      '- backend=qemu：catalogId 从镜像目录取官方云镜像（自动下载校验+cloud-init 全自动装机），',
      '  Windows 客户机用 kind=guided 条目 + isoPath（用户自备官方 ISO，引导式装机）'
    ].join('\n'),
    inputSchema: schema({
      backend: { type: 'string', enum: ['wsl', 'docker', 'qemu', 'android', 'ios'], description: '运行后端；iOS 是远程 Mac 官方 Simulator' },
      systemImage: { type: 'string', description: 'Android SDK 系统镜像包 ID' },
      deviceType: { type: 'string', description: 'Android 虚拟设备型号，默认 pixel_6' },
      runtimeId: { type: 'string', description: '远程 Mac 已安装的 iOS Simulator runtime identifier' },
      deviceTypeId: { type: 'string', description: '远程 Mac 的 Simulator device type identifier' },
      catalogId: { type: 'string', description: '镜像目录条目 id（推荐）' },
      image: { type: 'string', description: 'docker 镜像名（backend=docker 时可与 catalogId 二选一）' },
      distro: { type: 'string', description: 'WSL 发行版名（backend=wsl 时必填）' },
      isoPath: { type: 'string', description: '本地 ISO 路径（仅 qemu guided 条目）' },
      imagePath: { type: 'string', description: '独立模式：本地云镜像，复制并通过当前官方校验后使用' },
      installDir: { type: 'string', description: '独立模式 QEMU：完整安装父目录，每台电脑新建独立子目录' },
      installDistro: { type: 'boolean', description: 'wsl 后端：发行版未安装时是否代跑安装命令（需管理员，可能要重启）' },
      waitMs: { type: 'integer', description: 'qemu cloud：创建后等待 SSH 就绪的毫秒数（默认 0 不等待；首次开机建议 600000）' },
      memMb: { type: 'integer', description: 'qemu：内存 MB（默认 2048）' },
      cpus: {type:'integer',description:'虚拟 CPU 核数；Windows 标准运行时2–16，其余支持的后端1–32'},
      cpuPreference: {type:'string',enum:['auto','performance','efficiency'],description:'自动或宿主性能核/能效核偏好；仅支持可验证的 Windows 原生 QEMU，WSL 不支持物理核型选择'},
      diskGb: { type: 'integer', description: 'qemu：磁盘 GB（默认 20，guided 默认 64）' }
    }, ['backend'])
  },
  {
    name: 'agentos_env_start',
    description: '启动环境（wsl=首次激活；docker=start 容器；qemu=启动虚拟机）。',
    inputSchema: schema({
      id: { type: 'string', description: ENV_DESC },
      waitMs: { type: 'integer', description: 'qemu cloud：等待 SSH 就绪毫秒数（默认 0）' }
    }, ['id'])
  },
  { name: 'agentos_env_stop', description: '停止环境。', inputSchema: schema({ id: { type: 'string', description: ENV_DESC } }, ['id']) },
  { name:'agentos_desktop_open',description:'打开运行中的标准 Windows TigerVNC 桌面；图形交互由客户端 Computer Use 完成。',inputSchema:schema({id:{type:'string',description:ENV_DESC}},['id']) },
  {name:'agentos_control_status',description:'查询该 Guest 的统一控制能力、管理员通道和平台限制；不扩大客户端授权范围。',inputSchema:schema({id:{type:'string',description:ENV_DESC}},['id'])},
  {name:'agentos_runtime_status',description:'采样虚拟机运行状态、CPU 时间占比和宿主驻留内存；首次 CPU 采样为空，稍后再次采样。不可测量的数据明确为空。',inputSchema:schema({id:{type:'string',description:ENV_DESC}},['id'])},
  {name:'agentos_network_status',description:'核验 Windows 标准虚拟机的实际网络与配置。仅 isolationVerified:true 表示当前固定隔离配置已核验；未知或停止状态不视为已隔离。',inputSchema:schema({id:{type:'string',description:ENV_DESC}},['id'])},
  {name:'agentos_network_set',description:'为已停止的 Windows 标准虚拟机保存隔离或 NAT 网络模式。不会重启、不会中断运行中的测试；启动后须重新查询实际状态。',inputSchema:schema({id:{type:'string',description:ENV_DESC},mode:{type:'string',enum:['isolated','internet']},confirm:{type:'boolean'}},['id','mode','confirm'])},
  {name:'agentos_capture_start',description:'被动采集单台 Windows 标准虚拟机网卡的双向 Ethernet 数据包。不会开启外网。到时或达到总文件大小上限自动停止，包含被隔离规则丢弃的发送尝试；可能短暂增加网络延迟。',inputSchema:schema({id:{type:'string',description:ENV_DESC},durationSeconds:{type:'integer',minimum:5,maximum:900,description:'默认60秒'},maxBytes:{type:'integer',minimum:65536,maximum:134217728,description:'完整PCAP文件大小上限，默认16MiB'}},['id'])},
  {name:'agentos_capture_stop',description:'结束本台虚拟机指定抓包并保留文件，不停止虚拟机。',inputSchema:schema({id:{type:'string',description:ENV_DESC},captureId:{type:'string'}},['id','captureId'])},
  {name:'agentos_capture_list',description:'列出本台虚拟机的抓包状态、文件字节数、包数与完成后的 SHA256；不返回数据包内容。',inputSchema:schema({id:{type:'string',description:ENV_DESC}},['id'])},
  {name:'agentos_capture_delete',description:'永久删除指定虚拟机的一条已结束抓包及原始 PCAP，兼容已有历史记录；confirm:true 必填。正在采集或归属不明时拒绝。已导出的副本保留，不停止虚拟机。',inputSchema:schema({id:{type:'string',description:ENV_DESC},captureId:{type:'string'},confirm:{type:'boolean',description:'确认永久删除这条抓包及原始 PCAP'}},['id','captureId','confirm'])},
  {name:'agentos_capture_delete_many',description:'批量删除同一虚拟机的1–100条旧抓包及原始 PCAP。confirm:true 必填；正在采集的自动跳过且不停止，逐条返回 deleted/skipped/failed 及汇总。已导出的副本保留；非原子操作，响应不确定时先刷新列表，禁止自动重试。',inputSchema:schema({id:{type:'string',description:ENV_DESC},captureIds:{type:'array',minItems:1,maxItems:100,uniqueItems:true,items:{type:'string',pattern:'^[a-f0-9]{32}$'}},confirm:{type:'boolean',description:'确认永久删除所选抓包及原始 PCAP'}},['id','captureIds','confirm'])},
  {name:'agentos_capture_export',description:'校验并导出已结束的 PCAP 到 AGENTOS_TRANSFER_ROOT 内的新文件，供 Wireshark/tshark 或实验室分析，不覆盖既有结果。',inputSchema:schema({id:{type:'string',description:ENV_DESC},captureId:{type:'string'},hostPath:{type:'string',description:'交换目录内完整 .pcap 文件路径'}},['id','captureId','hostPath'])},
  {name:'agentos_desktop_screenshot',description:'获取授权 Guest 当前桌面的 PNG 图像，用于所有 MCP agent 的看图操作。',inputSchema:schema({id:{type:'string',description:ENV_DESC}},['id'])},
  {name:'agentos_desktop_input',description:'向授权 Guest 桌面移动/点击鼠标、按键、输入文本或滚动。坐标使用上一张截图的像素；操作后重新截图核对。',inputSchema:schema({id:{type:'string',description:ENV_DESC},action:{type:'string',enum:['move','click','key','text','scroll']},x:{type:'integer'},y:{type:'integer'},button:{type:'string',enum:['left','middle','right']},key:{type:'string',description:'如 ret、ctrl+c、alt+f4；使用小写键名'},text:{type:'string'},delta:{type:'integer',description:'滚动次数，正数向上，负数向下，最多20'}},['id','action'])},
  ...['upload','download'].map(direction=>({name:`agentos_${direction}_file`,description:`${direction==='upload'?'上传到 Windows Guest':'从 Windows Guest 下载'}二进制文件；privileged:true 可管理 Guest 系统文件。宿主路径必须位于所有者配置的 AGENTOS_TRANSFER_ROOT。下载不覆盖既有文件。`,inputSchema:schema({id:{type:'string',description:ENV_DESC},hostPath:{type:'string',description:'专用交换目录内的宿主完整文件路径'},guestPath:{type:'string',description:'Windows Guest 完整文件路径'},privileged:PRIVILEGED},['id','hostPath','guestPath'])})),
  {
    name: 'agentos_env_delete',
    description: '删除环境及其磁盘/快照（破坏性，必须 confirm:true）。',
    inputSchema: schema({
      id: { type: 'string', description: ENV_DESC },
      confirm: { type: 'boolean', description: '必须显式传 true' }
    }, ['id', 'confirm'])
  },
  {
    name: 'agentos_exec',
    description: '在已授权 Guest 内执行命令。需要安装软件、修改系统或管理服务时传 privileged:true，自动使用经验证的管理员/root 通道，无需桌面 UAC。所有 MCP agent 使用相同接口。',
    inputSchema: schema({
      id: { type: 'string', description: ENV_DESC },
      command: { type: 'string', description: 'shell 命令（环境内执行）' },
      privileged: PRIVILEGED,
      timeoutMs: { type: 'integer', description: `超时毫秒，默认 ${EXEC_TIMEOUT_DEFAULT}，上限 ${EXEC_TIMEOUT_MAX}` }
    }, ['id', 'command'])
  },
  { name: 'agentos_read_file', description: '读 Guest 文件；privileged:true 可读管理员/root 文件。', inputSchema: schema({ id: { type: 'string', description: ENV_DESC }, path: { type: 'string', description: '环境内绝对路径' }, privileged:PRIVILEGED }, ['id', 'path']) },
  { name: 'agentos_write_file', description: '写 Guest 文件（正文不经命令行；Windows 使用 SFTP）；privileged:true 可写管理员/root 文件。', inputSchema: schema({ id: { type: 'string', description: ENV_DESC }, path: { type: 'string', description: '环境内绝对路径' }, content: { type: 'string', description: '文件内容' },privileged:PRIVILEGED }, ['id', 'path', 'content']) },
  { name: 'agentos_list_files', description: '列 Guest 目录；privileged:true 可查看管理员/root 目录。', inputSchema: schema({ id: { type: 'string', description: ENV_DESC }, path: { type: 'string', description: '目录，默认 .' },privileged:PRIVILEGED }, ['id']) },
  {
    name: 'agentos_snapshot',
    description: '快照管理：create（wsl=export tar / docker=commit / qemu=qemu-img 内部快照）、restore、list。',
    inputSchema: schema({
      id: { type: 'string', description: ENV_DESC },
      action: { type: 'string', enum: ['create', 'restore', 'list'], description: '默认 create' },
      label: { type: 'string', description: '快照标签（create/restore 用）' },
      file: { type: 'string', description: 'wsl restore：快照 tar 路径' }
    }, ['id'])
  },
  { name: 'agentos_env_logs', description: '查看 qemu 环境的启动串口日志尾部（排障用）。', inputSchema: schema({ id: { type: 'string', description: ENV_DESC } }, ['id']) },
  {
    name: 'agentos_env_attach',
    description: 'guided 环境（用户自装 OS）装机完成后登记 SSH 端口，使 exec/read/write 可用。',
    inputSchema: schema({
      id: { type: 'string', description: ENV_DESC },
      sshPort: { type: 'integer', description: '宿主侧转发的 SSH 端口（create/start 返回值里）' },
      guestOs: { type:'string',enum:['windows','linux'],description:'客户机系统，Windows 镜像默认 windows' },
      sshUser: { type:'string',description:'Guest 本地 SSH 账户；Windows 必填，可使用普通账户' },
      keyFile: { type:'string',description:'宿主私钥绝对路径；密钥内容不进入工具参数' },
      knownHostsFile: { type:'string',description:'已核对 Guest 主机公钥的宿主 known_hosts 文件；Windows 必填' }
    }, ['id', 'sshPort'])
  },
  { name: 'agentos_app_install', description: '为专属 Android/iOS 设备安装应用；Android 为本机 APK，iOS 为 Mac 上的 Simulator .app。', inputSchema: schema({ id: { type: 'string' }, appPath: { type: 'string' } }, ['id', 'appPath']) },
  { name: 'agentos_device_screenshot', description: '读取专属 Android/iOS 设备的 PNG 截图。', inputSchema: schema({ id: { type: 'string' } }, ['id']) },
  { name: 'agentos_env_eject_iso', description: '安装后弹出 ISO，后续从系统盘启动；保留原 ISO 文件和现有系统盘。', inputSchema: schema({ id: { type: 'string' }, confirm: { type: 'boolean' } }, ['id', 'confirm']) }
];

function toolResult(value, { isError = false } = {}) {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) };
}

function clampTimeout(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return EXEC_TIMEOUT_DEFAULT;
  return Math.min(Math.max(Math.floor(num), 1000), EXEC_TIMEOUT_MAX);
}

export function createTools({
  registry,
  catalog,
  detectImpl,
  spawnDetached,
  runImpl,
  runOkImpl,
  whichImpl,
  findPortImpl,
  policy = null,
  platform = process.platform,
  now = () => new Date()
}) {
  const backends = {
    wsl: createWslBackend({ registry, whichImpl, runImpl, runOkImpl, platform }),
    docker: createDockerBackend({ whichImpl, runImpl, runOkImpl }),
    qemu: createQemuBackend({ registry, whichImpl, runImpl, runOkImpl, spawnDetached, findPortImpl, now, canOpenDisplay: env => {
      if(policy)policy.check('agentos_env_start',{id:env.id});
      return true;
    } }),
    ios: createIosBackend({ registry, whichImpl, runImpl, runOkImpl })
  };
  const runtimeMonitor=createRuntimeMonitor({registry,runImpl,whichImpl,platform});
  const network=createNetworkAnalysis({registry,runtime:createWindows11Runtime({registry,runImpl,whichImpl})});
  const backend = (name) => {
    if (name === 'android') return createAndroidBackend({ registry, platform, whichImpl, runImpl, runOkImpl, spawnDetached, env: androidEnvironment(registry) });
    const found = backends[name];
    if (!found) throw fail('INVALID_BACKEND', `未知后端：${name}`);
    return found;
  };
  async function operationGuest(args) {
    if(args.privileged!==undefined&&typeof args.privileged!=='boolean')throw fail('INVALID_PARAMS','privileged 必须为布尔值');
    const env=registry.get(args.id);
    return args.privileged?await elevatedGuest(env,backend(env.backend)):env;
  }

  function catalogEntry(id) {
    const entry = catalog.entries.find((item) => item.id === id);
    if (!entry) throw fail('CATALOG_NOT_FOUND', `镜像目录没有条目：${id}（用 agentos_env_create 前，先看 README/catalog/images.json）`);
    return entry;
  }

  async function ensureDistro(env, { installDistro = false } = {}) {
    try {
      await backends.wsl.ensureReady(env);
    } catch (error) {
      if ((error && error.code === 'DISTRO_MISSING') && installDistro) {
        await runOk(['wsl.exe', '--install', '-d', env.distro, '--no-launch'], { timeoutMs: 900_000 });
        return '已执行 wsl --install -d <distro> --no-launch：需要管理员与（可能的）重启；重启后再次 start。';
      }
      throw error;
    }
    return null;
  }

  const handlers = {
    async agentos_network_status(args){return toolResult(await network.status(args));},
    async agentos_network_set(args){return toolResult(await network.set(args));},
    async agentos_capture_start(args){return toolResult(await network.start(args));},
    async agentos_capture_stop(args){return toolResult(await network.stop(args));},
    async agentos_capture_list(args){return toolResult(await network.list(args));},
    async agentos_capture_delete(args){return toolResult(await network.delete(args));},
    async agentos_capture_delete_many(args){return toolResult(await network.deleteMany(args));},
    async agentos_capture_export(args){return toolResult(await network.export(args));},
    async agentos_runtime_status(args){return toolResult(await runtimeMonitor.sample(args));},
    async agentos_control_status(args){return toolResult({id:args.id,...describeGuestControl(registry.get(args.id))});},
    async agentos_desktop_screenshot(args){
      const env=registry.get(args.id),impl=backend(env.backend);
      if(env.managedOwner)throw fail('MANAGED_CONTROL_REQUIRED','托管桌面需通过 Core 的能力合同');
      if(!impl.screenshot)throw fail('UNSUPPORTED_DESKTOP','当前后端不支持桌面截图');
      const result=await impl.screenshot(env);
      return {content:[{type:'image',mimeType:result.mimeType,data:result.data},{type:'text',text:JSON.stringify({id:env.id,width:result.width,height:result.height})}]};
    },
    async agentos_desktop_input(args){
      const {id,...input}=args;validateDesktopInput(input);const env=registry.get(id),impl=backend(env.backend);
      if(env.managedOwner)throw fail('MANAGED_CONTROL_REQUIRED','托管桌面需通过 Core 的能力合同');
      if(!impl.desktopInput)throw fail('UNSUPPORTED_DESKTOP','当前后端不支持图形输入');
      return toolResult(await impl.desktopInput(env,input));
    },
    async agentos_status() {
      const detected = await detectImpl();
      const envs = registry.list().filter(env=>!policy?.allowsEnv || policy.allowsEnv(env.id));
      return toolResult({
        home: registry.home,
        platform: process.platform,
        envCount: envs.length,
        backends: Object.fromEntries(Object.entries(detected).map(([name, probe]) => [name, probe.available])),
        note: policy && policy.allowRoot !== true
          ? '独立模式仅开启只读工具；高权限操作需所有者显式启用，托管模式由 CetaMesh Core 单独授权。'
          : '环境内 root 无限制；宿主边界=VM/容器隔离 + 默认零宿主挂载。'
      });
    },

    async agentos_backend_list() {
      return toolResult(await detectImpl());
    },

    async agentos_env_list() {
      const envs = [];
      for (const env of registry.list()) {
        if(policy?.allowsEnv && !policy.allowsEnv(env.id))continue;
        let live = null;
        try { if (env.backend === 'docker') {
          live = await backends.docker.status(env).then((r) => r.status).catch((error) => (error && error.code === 'CONTAINER_MISSING' ? 'missing' : 'unknown'));
        } else if (['qemu', 'android', 'ios'].includes(env.backend)) {
          live = (await backend(env.backend).isRunning(env)) ? 'running' : 'stopped';
        }
        } catch { live = 'unknown'; /* 不可达不等同于已停止 */ }
        // Registry 可能保存 QEMU 登录口令、私钥路径、磁盘绝对路径。
        // 即便独立 MCP 只读，也不能把这些持久化机密全部返回给模型。
        const visible = Object.fromEntries([
          'id', 'backend', 'kind', 'distro', 'image', 'source', 'status',
          'memMb', 'smp', 'cpuPreference', 'cpuPolicyWarning', 'cpuPolicyApplied', 'createdAt', 'updatedAt', 'containerName', 'sshPort', 'sshReady', 'runtime', 'networkMode', 'installationMediaAttached', 'capabilities', 'systemImage', 'deviceType', 'androidSerial', 'linuxDesktop', 'desktopState'
        ].filter((key) => Object.hasOwn(env, key)).map((key) => [key, env[key]]));
        envs.push({ ...visible, liveStatus: live });
      }
      return toolResult({ environments: envs });
    },

    async agentos_env_create(args, context = {}) {
      // 受管来源只能来自 Core 验证过的第三参数，绝不从 model 提供的 args 读取归属。
      const trusted = context.trustedManaged;
      if (trusted && (args.installDir !== undefined || args.imagePath !== undefined || args.isoPath !== undefined)) throw fail('INVALID_REQUEST', '受管创建不接受宿主安装路径');
      if (trusted && ['android', 'ios'].includes(args.backend)) throw fail('INVALID_BACKEND', '移动设备适配暂仅用于独立 Owner 模式');
      if ((!['qemu', 'android'].includes(args.backend) && args.installDir) || (args.backend !== 'qemu' && (args.imagePath || args.isoPath))) throw fail('INVALID_PARAMS', '所选后端不支持此宿主路径参数');
      const managedOwner = trusted ? {
        namespace: trusted.namespace, scopeId: trusted.scopeId,
        workspaceId: trusted.workspaceId, taskId: trusted.taskId
      } : undefined;
      const kind = args.backend;
      const entry = args.catalogId ? catalogEntry(args.catalogId) : null;
      const waitMs = Math.min(Math.max(Number(args.waitMs) || 0, 0), EXEC_TIMEOUT_MAX);

      if (kind === 'android' || kind === 'ios') {
        const cpuChoice=validateCpuChoice({backend:kind,cpus:args.cpus??2,preference:args.cpuPreference??'auto'});
        if(kind==='ios'&&(args.cpus!==undefined||args.cpuPreference!==undefined))throw fail('RESOURCE_UNSUPPORTED','官方 iOS Simulator 由远程 Mac 分配资源，不支持独立 CPU 配额');
        if (args.installDir) validateInstallParent(args.installDir);
        if (entry && entry.backend !== kind) throw fail('INVALID_PARAMS', '镜像条目与移动设备后端不匹配');
        const impl = backend(kind);
        const memMb = args.memMb === undefined ? 2048 : Number(args.memMb);
        const options = kind === 'ios' ? { runtimeId: args.runtimeId, deviceTypeId: args.deviceTypeId } : { systemImage: args.systemImage || entry?.source?.systemImage, deviceType: args.deviceType || 'pixel_6', memMb };
        await impl.validateCreate(options);
        const draft = await registry.create({ backend: kind, kind: kind === 'ios' ? 'simulator' : 'emulator', image: entry?.id || kind, status: 'creating', memMb,...(kind==='android'?{smp:cpuChoice.cpus}: {}) });
        try {
          if (args.installDir) { draft.storageDir = createInstallStorage(args.installDir, draft.id).root; await registry.update(draft.id, { storageDir: draft.storageDir }); }
          if (impl.artifactPaths) await registry.update(draft.id, impl.artifactPaths(draft));
          const meta = await impl.prepare(draft, options);
          const env = await registry.update(draft.id, { ...meta, status: 'created', capabilities: kind === 'ios' ? { exec: false, files: false, root: false, snapshots: false } : meta.capabilities });
          return toolResult({ env, next: '设备已创建，可启动并查看设备画面。' });
        } catch (error) { await registry.update(draft.id, { status: 'error' }); throw error; }
      }

      if (kind === 'wsl') {
        if(args.cpus!==undefined||args.cpuPreference!==undefined)throw fail('RESOURCE_UNSUPPORTED','独立 WSL 发行版不能单独分配宿主 CPU；不会修改全局 WSL 资源');
        const distro = String(args.distro || (entry && entry.source.distro) || '');
        if (!distro) throw fail('INVALID_PARAMS', 'wsl 创建需要 distro 或 catalogId');
        if (registry.list().some((env) => env.backend === 'wsl' && env.distro === distro)) {
          throw fail('ENV_EXISTS', `WSL 发行版已登记为环境：${distro}（一个发行版即一个环境）`);
        }
        const env = await registry.create({
          backend: 'wsl', distro, image: distro,
          source: entry ? entry.id : 'custom', status: 'new',
          ...(managedOwner ? { managedOwner } : {})
        });
        const installNote = await ensureDistro({ ...env, distro }, { installDistro: args.installDistro === true });
        return toolResult({
          env, next: installNote
            || '发行版已就绪。agentos_env_start 激活后即可 agentos_exec（root）。'
        });
      }

      if (kind === 'docker') {
        const cpuChoice=validateCpuChoice({backend:kind,cpus:args.cpus??2,preference:args.cpuPreference??'auto'});
        if(cpuChoice.cpus>16)throw fail('RESOURCE_LIMIT','Docker CPU 配额最大16');
        const image = String(args.image || (entry && entry.source.image) || '');
        if (!image) throw fail('INVALID_PARAMS', 'docker 创建需要 image 或 catalogId');
        const draft = await registry.create({
          backend: 'docker', image, source: entry ? entry.id : 'custom', status: 'creating',
          memMb: Number(args.memMb) || 2048,
          smp:cpuChoice.cpus,
          ...(managedOwner ? { managedOwner } : {})
        });
        try {
          const meta = await backends.docker.create(draft, { image, memoryMb: draft.memMb });
          const env = await registry.update(draft.id, meta);
          return toolResult({ env, next: '容器已运行，直接 agentos_exec（root）。' });
        } catch (error) {
          await registry.remove(draft.id).catch(() => { /* 创建失败清理尽力而为 */ });
          throw error;
        }
      }

      if (kind === 'qemu') {
        if (!entry) throw fail('INVALID_PARAMS', 'qemu 创建需要 catalogId（镜像目录提供官方源与校验）');
        if (args.installDir !== undefined) validateInstallParent(args.installDir);
        if (entry.kind === 'guided' && args.imagePath) throw fail('INVALID_PARAMS', 'ISO 安装不能使用云镜像路径');
        if (entry.kind === 'guided' && !args.isoPath) throw fail('ISO_MISSING', '请选择已下载的官方 ISO 文件');
        const source = entry.source || {};
        const automaticWindowsDisplay = platform === 'win32' && entry.kind === 'guided' && entry.os === 'windows' && (entry.arch || 'x86_64') === 'x86_64';
        if(automaticWindowsDisplay&&args.memMb!==undefined&&(!Number.isInteger(args.memMb)||args.memMb<4096||args.memMb>32768))throw fail('RESOURCE_LIMIT','Windows 标准虚拟机内存必须为4096–32768 MB');
        const runtime=automaticWindowsDisplay?'wsl-standard':undefined;
        const preference=args.cpuPreference??'auto';
        const cpuChoice=validateCpuChoice({backend:'qemu',runtime,cpus:args.cpus??(automaticWindowsDisplay?4:2),preference,topology:preference==='auto'?undefined:await detectCpuPolicy({runImpl,platform})});
        const draft = await registry.create({
          backend: 'qemu', kind: entry.kind || 'cloud', arch: entry.arch || 'x86_64',
          image: entry.id, source: entry.id, status: 'creating',
          memMb: Number(args.memMb) || (automaticWindowsDisplay ? 4096 : 2048),
          smp:cpuChoice.cpus,cpuPreference:preference,
          ...(automaticWindowsDisplay ? {graphics:'qxl',displayMode:'tigervnc',runtime:'wsl-standard',windowsDisplayProfile:'qxl-fullhd-v1'} : {}),
          ...(managedOwner ? { managedOwner } : {})
        });
        try {
          let storage = null;
          if (args.installDir || args.imagePath) {
            storage = createInstallStorage(args.installDir || path.join(registry.home, 'computers'), draft.id);
            draft.storageDir = storage.root;
            Object.assign(draft, backends.qemu.artifactPaths(draft));
            await registry.update(draft.id, { storageDir: storage.root, ...backends.qemu.artifactPaths(draft) });
          }
          if (entry.kind === 'guided') {
            if (!args.isoPath) {
              await registry.remove(draft.id).catch(() => { /* 清理 */ });
              return toolResult({
                error: 'guided 条目需要用户自备官方 ISO',
                instructions: `从 ${source.instructionsUrl || '官方站点'} 下载 ISO 到本机，然后带 isoPath 参数重新创建。`,
                catalogEntry: entry
              }, { isError: true });
            }
            const meta = await backends.qemu.prepareGuided(draft, { isoFile: args.isoPath, diskGb: Number(args.diskGb) || 64 });
            const env = await registry.update(draft.id, { ...meta, status: 'created' });
            return toolResult({
              env,
              next: [
                '引导式装机：1) agentos_env_start（弹出显示窗口，从 ISO 引导）；',
                '2) 在窗口里完成 OS 安装并启用 OpenSSH server（README 有步骤）；',
                `3) 记下 start 返回的 sshPort，调用 agentos_env_attach {id, sshPort}。`
              ].join('\n')
            });
          }
          const baseFile = path.join(storage?.paths.images || registry.paths.images, `${entry.id}.${source.format || 'qcow2'}`);
          if (storage) await registry.update(draft.id, { baseImageFile: baseFile });
          const download = args.imagePath ? await copyVerifiedCloudImage(args.imagePath, baseFile, source) : await downloadToFile(source.url, baseFile, {
            checksumUrl: source.checksumUrl,
            algorithm: source.algorithm || 'sha256'
          });
          const meta = await backends.qemu.prepare(draft, {
            baseImageFile: baseFile,
            diskGb: Number(args.diskGb) || 20
          });
          const env = await registry.update(draft.id, {
            ...meta, baseImageFile: baseFile,
            rootPassword: meta.rootPassword, status: 'created'
          });
          return toolResult({
            env,
            download,
            rootPassword: meta.rootPassword,
            next: '建盘完成（backing file 指向官方镜像）。agentos_env_start {id, waitMs:600000} 首次开机并等待 cloud-init 装机完成。'
          });
        } catch (error) {
          if (draft.storageDir) await registry.update(draft.id, { status: 'error' }).catch(() => { /* 保留失败环境供恢复 */ });
          else await registry.remove(draft.id).catch(() => { /* 清理 */ });
          throw error;
        }
      }

      throw fail('INVALID_BACKEND', `未知后端：${kind}`);
    },

    async agentos_env_start(args) {
      const env = registry.get(args.id);
      const impl = backend(env.backend);
      const merged = { ...env };
      // waitMs 缺省=不等待；只有显式给值才 clamp（0 不能被 clamp 成默认超时）
      const waitMs = args.waitMs === undefined || args.waitMs === null || args.waitMs === 0 ? 0 : clampTimeout(args.waitMs);
      const result = await impl.start(merged, { waitMs });
      const patch = { status: 'running' };
      for (const key of ['pid', 'sshPort', 'accel', 'runtime']) {
        if (merged[key] !== undefined && merged[key] !== env[key]) patch[key] = merged[key];
      }
      if (result.sshReady !== undefined) patch.sshReady = result.sshReady;
      for (const key of ['androidSerial', 'consolePort', 'pid', 'accel', 'adbReady']) if (result[key] !== undefined) patch[key] = result[key];
      if(result.cpuPolicy){patch.cpuPolicyApplied=result.cpuPolicy.applied===true;patch.cpuPolicyWarning=null;}
      if(result.cpuPolicyWarning){patch.cpuPolicyApplied=false;patch.cpuPolicyWarning=result.cpuPolicyWarning;}
      const updated = await registry.update(env.id, patch);
      return toolResult({ env: updated, result });
    },

    async agentos_env_stop(args) {
      const env = registry.get(args.id);
      const impl = backend(env.backend);
      const result = await impl.stop(env);
      await registry.update(env.id, { status: 'stopped' });
      return toolResult({ result });
    },

    async agentos_env_delete(args) {
      if (args.confirm !== true) {
        return toolResult({ error: '破坏性操作：请带 confirm:true 重新调用以确认删除（含磁盘与快照）' }, { isError: true });
      }
      const env = registry.get(args.id);
      const impl = backend(env.backend);
      const result = await impl.delete(env);
      await registry.remove(env.id);
      return toolResult({ result });
    },

    async agentos_exec(args) {
      const env = await operationGuest(args),impl=backend(env.backend);
      const result = await impl.exec(env, String(args.command || ''), {
        timeoutMs: clampTimeout(args.timeoutMs)
      });
      return toolResult({
        code: result.code,
        stdout: result.stdout,
        stderr: result.stderr,
        ...(result.code === 0 ? {} : { note: '命令非零退出（在沙箱内，失败是普通结果而非策略拒绝）' })
      });
    },
    async agentos_desktop_open(args) {
      const env=registry.get(args.id);if(env.backend!=='qemu')throw fail('INVALID_ENV','桌面入口需要 QEMU Windows');
      return toolResult(await backend('qemu').openDisplay(env));
    },
    async agentos_upload_file(args) {
      const env=await operationGuest(args);if(env.backend!=='qemu')throw fail('INVALID_ENV','二进制传输需要 QEMU Windows');
      return toolResult(await backend('qemu').uploadFile(env,args.hostPath,args.guestPath));
    },
    async agentos_download_file(args) {
      const env=await operationGuest(args);if(env.backend!=='qemu')throw fail('INVALID_ENV','二进制传输需要 QEMU Windows');
      return toolResult(await backend('qemu').downloadFile(env,args.guestPath,args.hostPath));
    },

    async agentos_read_file(args) {
      const env = await operationGuest(args);
      const content = await backend(env.backend).readFile(env, String(args.path || ''));
      return toolResult({ path: args.path, bytes: Buffer.byteLength(content), content: content.length > 400_000 ? `${content.slice(0, 400_000)}\n…[截断]` : content });
    },

    async agentos_write_file(args) {
      const env = await operationGuest(args);
      const content = String(args.content ?? '');
      if (content.length > WRITE_CONTENT_MAX) throw fail('CONTENT_TOO_LARGE', `内容超过 ${WRITE_CONTENT_MAX} 字节`);
      const result = await backend(env.backend).writeFile(env, String(args.path || ''), content);
      return toolResult(result);
    },

    async agentos_list_files(args) {
      const env = await operationGuest(args);
      const listing = await backend(env.backend).listFiles(env, args.path ? String(args.path) : '.');
      return toolResult({ path: args.path || '.', listing });
    },

    async agentos_env_eject_iso(args) {
      if (args.confirm !== true) throw fail('APPROVAL_REQUIRED', '请确认弹出安装盘并改为系统盘启动');
      const env = registry.get(args.id);
      if (env.backend !== 'qemu' || env.kind !== 'guided') throw fail('INVALID_ENV', '只有 ISO 安装的虚拟机可弹出安装盘');
      const result = await backend('qemu').ejectInstallationMedia(env);
      await registry.update(env.id, { installationMediaAttached: false });
      return toolResult(result);
    },

    async agentos_app_install(args) {
      const env = registry.get(args.id); const impl = backend(env.backend);
      if (!impl.installApp) throw fail('UNSUPPORTED', '此后端不支持设备应用安装');
      return toolResult(await impl.installApp(env, { appPath: args.appPath }));
    },

    async agentos_device_screenshot(args) {
      const env = registry.get(args.id); const impl = backend(env.backend);
      if (!impl.screenshot) throw fail('UNSUPPORTED', '此后端不支持设备截图');
      return toolResult(await impl.screenshot(env));
    },

    async agentos_snapshot(args) {
      const env = registry.get(args.id);
      const impl = backend(env.backend);
      const action = args.action || 'create';
      if (!impl.snapshot) throw fail('UNSUPPORTED', `${env.backend} 后端不支持快照`);
      if (action === 'create') {
        if (env.backend === 'docker' && args.label && (env.snapshots || []).some((row) => row.label === args.label)) {
          throw fail('SNAPSHOT_EXISTS', '同名快照已存在，避免覆盖历史恢复点');
        }
        const result = await impl.snapshot(env, { label: args.label });
        if (env.backend === 'docker') {
          await registry.update(env.id, { snapshots: [...(env.snapshots || []), { label: result.label, image: result.image }] });
        }
        return toolResult({ action, result });
      }
      if (action === 'restore') {
        let result;
        if (env.backend === 'wsl') {
          result = await impl.restore(env, args.file);
        } else if (env.backend === 'docker') {
          const snapshot = (env.snapshots || []).find((row) => row.label === args.label);
          if (!snapshot) throw fail('SNAPSHOT_NOT_FOUND', '快照不属于当前 AgentOS 环境或尚未创建');
          result = await impl.restore(env, snapshot.image);
          await registry.update(env.id, { image: snapshot.image, status: 'running' });
        } else {
          result = await impl.restore(env, { label: args.label });
        }
        return toolResult({ action, result });
      }
      if (action === 'list') {
        if (env.backend === 'docker') return toolResult({ action, result: env.snapshots || [] });
        if (!impl.listSnapshots) return toolResult({ action, result: `${env.backend} 后端无内置快照列表` });
        return toolResult({ action, result: await impl.listSnapshots(env) });
      }
      throw fail('INVALID_PARAMS', `未知快照 action：${action}`);
    },

    async agentos_env_logs(args) {
      const env = registry.get(args.id);
      if (env.backend !== 'qemu') return toolResult({ note: '只有 qemu 后端有串口日志' });
      return toolResult({ log: backend('qemu').readBootLog(env) });
    },

    async agentos_env_attach(args) {
      const env = registry.get(args.id);
      if (env.backend !== 'qemu' || env.kind !== 'guided') {
        throw fail('INVALID_ENV', '只有 qemu guided 环境需要 attach');
      }
      const patch = await backend('qemu').attach(env, { sshPort: args.sshPort,guestOs:args.guestOs,sshUser:args.sshUser,keyFile:args.keyFile,knownHostsFile:args.knownHostsFile });
      const updated = await registry.update(env.id, patch);
      return toolResult({ env: updated, next: '已 attach，agentos_exec 可用。' });
    }
  };

  return {
    listTools() {
      return TOOL_DEFINITIONS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
    },

    async call(name, args, context = {}) {
      const handler = handlers[name];
      if (!handler) {
        return toolResult({ error: `未知工具：${name}` }, { isError: true });
      }
      try {
        if (policy) policy.check(name, args || {}, context);
        return await handler(args || {}, context);
      } catch (error) {
        const code = error && error.code ? error.code : 'INTERNAL';
        const message = error && error.message ? error.message : String(error);
        return toolResult({ error: message, code }, { isError: true });
      }
    }
  };
}
