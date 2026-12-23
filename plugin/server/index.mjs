// AgentOS 插件 —— MCP stdio server 入口。
//
// 任何支持 MCP 的 agent 软件都能以子进程方式拉起本文件（stdio 传输）：
//   command: node
//   args: [<本文件绝对路径>]
//   env:   AGENTOS_HOME（可选，默认 ~/.agentos）
//
// 协议：JSON-RPC 2.0，换行分隔（MCP stdio 约定）。stdout 只输出协议帧，
// 一切日志走 stderr。支持的 method：initialize / notifications/initialized /
// tools/list / tools/call / ping。
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { createRegistry } from './registry.js';
import { detectBackends } from './detect.js';
import { createTools } from './tools.js';
import { createUnmanagedPolicy } from './policy.js';
import { defaultSpawnDetached } from './runtime.js';

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function loadCatalog() {
  return JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'catalog', 'images.json'), 'utf8'));
}

function loadVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'package.json'), 'utf8'));
    return String(pkg.version || '0.0.0');
  } catch {
    // package.json 缺失不影响服务能力
    return '0.0.0';
  }
}

/** 默认的分离式 QEMU 启动器已移至 runtime.js（index/cli 共用）。 */
const PROTOCOL_VERSION = '2024-11-05';
const SERVER_INFO = { name: 'agentos', version: loadVersion() };

function writeFrame(object) {
  process.stdout.write(`${JSON.stringify(object)}\n`);
}

function errorResponse(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

async function main() {
  const registry = createRegistry({});
  registry.init();
  const catalog = loadCatalog();
  const tools = createTools({
    registry,
    catalog,
    policy: createUnmanagedPolicy({ allowRoot: process.env.AGENTOS_UNMANAGED_ALLOW_ROOT === '1',allowedEnvIds:process.env.AGENTOS_ALLOWED_ENV_IDS?.split(',') }),
    detectImpl: () => detectBackends({}),
    spawnDetached: defaultSpawnDetached
  });

  const handlers = {
    initialize() {
      return {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO
      };
    },
    'tools/list'() {
      return { tools: tools.listTools() };
    },
    async 'tools/call'(params) {
      const name = params && params.name;
      const args = params && params.arguments ? params.arguments : {};
      return await tools.call(name, args);
    },
    ping() {
      return {};
    }
  };

  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', async (chunk) => {
    buffer += chunk;
    for (;;) {
      const newline = buffer.indexOf('\n');
      if (newline < 0) break;
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      await handleLine(line);
    }
  });
  process.stdin.on('end', () => process.exit(0));
  process.stdin.on('error', () => process.exit(1));

  async function handleLine(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch (error) {
      writeFrame(errorResponse(null, -32700, `解析错误：${error.message}`));
      return;
    }
    const { id, method, params } = message || {};
    const isNotification = id === undefined || id === null;
    if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
      return; // 通知不回包
    }
    const handler = handlers[method];
    if (!handler) {
      if (!isNotification) writeFrame(errorResponse(id, -32601, `未知方法：${String(method)}`));
      return;
    }
    try {
      const result = await handler(params);
      if (!isNotification) writeFrame({ jsonrpc: '2.0', id, result });
    } catch (error) {
      if (!isNotification) {
        writeFrame(errorResponse(id, -32603, `内部错误：${(error && error.message) || String(error)}`));
      }
      process.stderr.write(`[agentos] ${method} 失败：${(error && error.stack) || error}\n`);
    }
  }

  process.stderr.write(`[agentos] MCP server 就绪（${SERVER_INFO.version}，数据目录 ${registry.home}）\n`);
}

main().catch((error) => {
  process.stderr.write(`[agentos] 启动失败：${(error && error.stack) || error}\n`);
  process.exit(1);
});
