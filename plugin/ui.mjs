#!/usr/bin/env node
// AgentOS 引擎 —— 控制台的本地内核（与 CetaMesh Desktop 的"Node 内核 + 原生壳"同构）。
//
//   node ui.mjs [--port 8931]
//
// 只提供 127.0.0.1 JSON API，不渲染网页。原生控制台（console-rs 的 AgentOSConsole）
// 通过 <数据目录>/console.json 发现本引擎。日常使用请直接双击 console.cmd（会自动
// 拉起引擎与原生窗口）；本文件通常由启动器或原生窗口拉起，也可手动常驻。
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)));

async function main() {
  const argv = process.argv.slice(2);
  const port = Number(argv.includes('--port') ? argv[argv.indexOf('--port') + 1] : 0) || 0;

  const { createRegistry } = await import('./server/registry.js');
  const { detectBackends } = await import('./server/detect.js');
  const { createTools } = await import('./server/tools.js');
  const { createUnmanagedPolicy } = await import('./server/policy.js');
  const { defaultSpawnDetached } = await import('./server/runtime.js');
  const { createUiServer } = await import('./server/ui-server.js');
  const { createSetupService, createInstallService } = await import('./server/setup.js');
  const { createWindows11HostService } = await import('./server/windows11.js');
  const { createMobileServices } = await import('./server/mobile.js');
  const { createLinuxDesktopService } = await import('./server/linux-desktop.js');
  const { createWindowsInstallService } = await import('./server/windows-install.js');
  const { createQemuBackend } = await import('./server/backends/qemu.js');
  const { runInstaller, registrationStatus } = await import('./install.mjs');

  const registry = createRegistry({});
  registry.init();
  const catalogLoader = () => JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'catalog', 'images.json'), 'utf8'));
  let version = '0.0.0';
  try {
    version = String(JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'package.json'), 'utf8')).version || version);
  } catch {
    // 版本号读取失败不影响功能
  }

  let localManage = process.env.AGENTOS_UNMANAGED_ALLOW_ROOT === '1' || argv.includes('--allow-unmanaged-root');
  const localPolicy=()=>createUnmanagedPolicy({allowRoot:localManage,allowedEnvIds:process.env.AGENTOS_ALLOWED_ENV_IDS?.split(',')});
  localPolicy();
  const tools = createTools({
    registry,
    policy: { check(name,args){localPolicy().check(name,args);}, allowsEnv(id){return localPolicy().allowsEnv(id);} },
    catalog: catalogLoader(),
    detectImpl: () => detectBackends({}),
    spawnDetached: defaultSpawnDetached
  });

  const linuxDesktopService=createLinuxDesktopService({registry,backend:createQemuBackend({registry,spawnDetached:defaultSpawnDetached}),canManage:()=>localManage});
  const windowsInstallService=createWindowsInstallService({registry,backend:createQemuBackend({registry,spawnDetached:defaultSpawnDetached}),canManage:()=>localManage});
  const engine = createUiServer({
    linuxDesktopService,
    windows11Service: createWindows11HostService({ registry, canManage: () => localManage }),
    mobileService: createMobileServices({ registry, canManage: () => localManage }),
    setupService: createSetupService(),
    installService: createInstallService({ tools, catalogLoader, linuxDesktopService, windowsInstallService, canManage: () => localManage }),
    canManage: () => localManage,
    setManage: (enabled) => { localManage = enabled; },
    tools,
    registry,
    catalogLoader,
    version,
    runInstaller,
    registrationStatusImpl: registrationStatus,
    port
  });
  const { port: actualPort } = await engine.listen();

  process.stdout.write([
    '',
    '  AgentOS 引擎（仅本地 API，无网页；原生窗口：console-rs/AgentOSConsole）',
    `  端口：${actualPort}（连接信息已写入 ${engine.consoleFile}）`,
    `  数据目录：${registry.home}`,
    '  Ctrl+C 退出（原生控制台会在引擎不在时自动重新拉起）。',
    ''
  ].join('\n'));

  const shutdown = () => { engine.close().finally(() => process.exit(0)); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((error) => {
  process.stderr.write(`AgentOS 引擎启动失败：${(error && error.stack) || error}\n`);
  process.exit(1);
});
