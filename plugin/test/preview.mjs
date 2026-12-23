// Offline native-UI fixture only. No commands, installers, downloads or real Guest access.
import fs from 'node:fs';
import path from 'node:path';
import { createUiServer } from '../server/ui-server.js';
import { createRegistry } from '../server/registry.js';
import { createSetupService } from '../server/setup.js';

if (!process.env.AGENTOS_HOME?.includes('.ui-preview')) throw new Error('Preview requires a dedicated .ui-preview data directory');
const registry = createRegistry({ home: process.env.AGENTOS_HOME });
registry.init();
const probes = { qemu: { available: true, version: 'QEMU · 离线界面演示' }, docker: { available: false, installed: true, reason: '请启动 Docker Desktop' }, wsl: { available: false, reason: '尚未准备 WSL2' } };
const catalogLoader = () => JSON.parse(fs.readFileSync(new URL('../catalog/images.json', import.meta.url), 'utf8'));
const envs = [{ id: 'ubuntu-workspace-demo', backend: 'qemu', image: 'Ubuntu 24.04 LTS', liveStatus: 'running', status: 'running', createdAt: '2026-11-07', sshPort: 45679 },
  { id: 'debian-research-demo', backend: 'docker', image: 'Debian 12', liveStatus: 'stopped', status: 'stopped', createdAt: '2026-11-07' }];
const tools = { async call(name) {
  let body = name === 'agentos_backend_list' ? probes : name === 'agentos_env_list' ? { environments: envs } : { code: 'PREVIEW_ONLY', error: '离线界面演示不执行真实操作' };
  return { content: [{ text: JSON.stringify(body) }], ...(['agentos_backend_list', 'agentos_env_list'].includes(name) ? {} : { isError: true }) };
} };
let permission = false;
const server = createUiServer({ tools, registry, catalogLoader, version: '2.0.0 · 离线界面演示', canManage: () => permission,
  setManage: (value) => { permission = value; },
  setupService: createSetupService({ platform: 'win32', detectImpl: async () => probes, whichImpl: (s) => s,
    runImpl: async () => ({ code: 1, stderr: 'PREVIEW_ONLY' }) }) });
await server.listen();
console.log('Offline preview engine ready');
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close().then(() => process.exit(0)));
