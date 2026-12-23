#!/usr/bin/env node
// AgentOS 插件 —— 本地管理 CLI（owner 不经 agent 也能操作同一套环境）。
//
// 用法：
//   node cli.mjs doctor                       # 三后端探测 + 安装指引 + 环境总览
//   node cli.mjs list                         # 环境列表
//   node cli.mjs create --backend docker --image ubuntu:24.04
//   node cli.mjs create --backend qemu --catalogId qemu-ubuntu-24.04 --waitMs 600000
//   node cli.mjs start/stop/delete --id <env> [--confirm]
//   node cli.mjs exec --id <env> -- "任意命令"
//   node cli.mjs read/write/ls --id <env> [--path /x] [--content "…"]
//   node cli.mjs snapshot --id <env> --action create|restore|list [--label x] [--file x.tar]
//   node cli.mjs logs --id <env>              # qemu 串口日志
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)));

async function buildContext() {
  const { createRegistry } = await import('./server/registry.js');
  const { detectBackends } = await import('./server/detect.js');
  const { createTools } = await import('./server/tools.js');
  const { createUnmanagedPolicy } = await import('./server/policy.js');
  const { defaultSpawnDetached } = await import('./server/runtime.js');
  const fs = await import('node:fs');
  const registry = createRegistry({});
  registry.init();
  const catalog = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'catalog', 'images.json'), 'utf8'));
  const tools = createTools({
    registry,
    policy: createUnmanagedPolicy({ allowRoot: process.env.AGENTOS_UNMANAGED_ALLOW_ROOT === '1' || process.argv.includes('--allow-unmanaged-root'),allowedEnvIds:process.env.AGENTOS_ALLOWED_ENV_IDS?.split(',') }),
    catalog,
    detectImpl: () => detectBackends({}),
    spawnDetached: defaultSpawnDetached
  });
  return tools;
}

function failWith(error) {
  process.stderr.write(`错误：${(error && error.message) || error}${error && error.code ? `（${error.code}）` : ''}\n`);
  process.exitCode = 1;
}

function argValue(argv, flag, fallback = null) {
  const index = argv.indexOf(flag);
  if (index < 0) return fallback;
  return argv[index + 1];
}

function positionalAfter(argv, marker) {
  const index = argv.indexOf(marker);
  if (index < 0 || index + 1 >= argv.length) return null;
  return argv.slice(index + 1).join(' ');
}

async function main() {
  const argv = process.argv.slice(2);
  const command = argv[0] || 'help';
  const tools = await buildContext();

  const print = (value) => process.stdout.write(`${typeof value === 'string' ? value : JSON.stringify(value, null, 2)}\n`);
  const call = async (name, args) => {
    const result = await tools.call(name, args);
    const text = result.content[0] && result.content[0].text;
    print(text);
    if (result.isError) process.exitCode = 1;
  };

  switch (command) {
    case 'doctor': {
      await call('agentos_backend_list');
      await call('agentos_status');
      return;
    }
    case 'list':
      await call('agentos_env_list');
      return;
    case 'create':
      await call('agentos_env_create', {
        backend: argValue(argv, '--backend'),
        catalogId: argValue(argv, '--catalogId'),
        image: argValue(argv, '--image'),
        distro: argValue(argv, '--distro'),
        isoPath: argValue(argv, '--isoPath'),
        installDistro: argv.includes('--install-distro'),
        waitMs: Number(argValue(argv, '--waitMs', '0')) || 0,
        memMb: Number(argValue(argv, '--memMb', '0')) || undefined,
        diskGb: Number(argValue(argv, '--diskGb', '0')) || undefined
      });
      return;
    case 'start':
      await call('agentos_env_start', { id: argValue(argv, '--id'), waitMs: Number(argValue(argv, '--waitMs', '0')) || 0 });
      return;
    case 'stop':
      await call('agentos_env_stop', { id: argValue(argv, '--id') });
      return;
    case 'attach':
      await call('agentos_env_attach',{id:argValue(argv,'--id'),sshPort:Number(argValue(argv,'--sshPort')),guestOs:argValue(argv,'--guestOs'),sshUser:argValue(argv,'--sshUser'),keyFile:argValue(argv,'--keyFile'),knownHostsFile:argValue(argv,'--knownHostsFile')});
      return;
    case 'desktop':
      await call('agentos_desktop_open',{id:argValue(argv,'--id')});
      return;
    case 'upload':
    case 'download':
      await call(command==='upload'?'agentos_upload_file':'agentos_download_file',{id:argValue(argv,'--id'),hostPath:argValue(argv,'--hostPath'),guestPath:argValue(argv,'--guestPath')});
      return;
    case 'delete':
      await call('agentos_env_delete', { id: argValue(argv, '--id'), confirm: argv.includes('--confirm') });
      return;
    case 'exec': {
      const commandText = positionalAfter(argv, '--');
      if (!commandText) {
        failWith(new Error('用法：cli.mjs exec --id <env> -- <命令>'));
        return;
      }
      await call('agentos_exec', { id: argValue(argv, '--id'), command: commandText });
      return;
    }
    case 'read':
      await call('agentos_read_file', { id: argValue(argv, '--id'), path: argValue(argv, '--path') });
      return;
    case 'write':
      await call('agentos_write_file', { id: argValue(argv, '--id'), path: argValue(argv, '--path'), content: argValue(argv, '--content', '') });
      return;
    case 'ls':
      await call('agentos_list_files', { id: argValue(argv, '--id'), path: argValue(argv, '--path', '.') });
      return;
    case 'snapshot':
      await call('agentos_snapshot', {
        id: argValue(argv, '--id'),
        action: argValue(argv, '--action', 'create'),
        label: argValue(argv, '--label'),
        file: argValue(argv, '--file')
      });
      return;
    case 'logs':
      await call('agentos_env_logs', { id: argValue(argv, '--id') });
      return;
    case 'install': {
      const { runInstaller } = await import('./install.mjs');
      process.exitCode = runInstaller(process.argv.slice(3));
      return;
    }
    case 'help':
    default:
      print([
        'AgentOS CLI —— 沙箱电脑管理（与 MCP 工具同一套实现）',
        '',
        '  doctor    三后端探测 + 总览',
        '  list      环境列表',
        '  create    --backend wsl|docker|qemu [--catalogId x] [--image x] [--distro x] [--isoPath x] [--waitMs n]',
        '  start     --id <env> [--waitMs n]',
        '  stop      --id <env>',
        '  exec      --id <env> -- <命令>',
        '  read      --id <env> --path <文件>',
        '  write     --id <env> --path <文件> --content <文本>',
        '  ls        --id <env> [--path <目录>]',
        '  snapshot  --id <env> --action create|restore|list [--label x] [--file x.tar]',
        '  logs      --id <env>',
        '  attach    --id <env> --sshPort <n> --guestOs windows --sshUser <user> --keyFile <path> --knownHostsFile <path>（Owner 连接验证）',
        '  desktop   --id <env>（打开运行中的标准 Windows TigerVNC）',
        '  upload/download --id <env> --hostPath <交换目录内文件> --guestPath <Windows完整路径>',
        '  delete    --id <env> --confirm',
        '  install   MCP 注册（--target dsh|claude|codex|generic|all，见 install.mjs）',
        '  默认只读。所有者可设 AGENTOS_UNMANAGED_ALLOW_ROOT=1 或传 --allow-unmanaged-root 开启本地高权限工具。'
      ].join('\n'));
  }
}

main().catch(failWith);
