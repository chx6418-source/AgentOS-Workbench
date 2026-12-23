#!/usr/bin/env node
// Core 专用 stdio 服务。独立 MCP 无法调用，必须由可信 Core 传入独立 HOME 和随机会话密钥。
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createRegistry } from '../registry.js';
import { createTools } from '../tools.js';
import { detectBackends } from '../detect.js';
import { defaultSpawnDetached } from '../runtime.js';
import { createManagedDispatcher, createHmacAuthorizer, resolveManagedHome, MANAGED_PROTOCOL } from './dispatcher.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const MAX_FRAME = 256 * 1024;

function emit(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

async function main() {
  const key = process.env.CETAMESH_AGENTOS_SESSION_KEY;
  const home = resolveManagedHome(process.env.CETAMESH_AGENTOS_MANAGED_HOME);
  const authorize = createHmacAuthorizer({ sessionKey: key });
  const namespace = 'cetamesh-managed';
  const registry = createRegistry({ home });
  registry.init();
  const catalog = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/images.json'), 'utf8'));
  const tools = createTools({ registry, catalog, detectImpl: () => detectBackends({}),
    spawnDetached: defaultSpawnDetached,
    policy: {
      check(_name, _args, context) {
        if (!context?.trustedManaged || context.trustedManaged.namespace !== namespace) {
          const error = new Error('只有 Core 授权的操作可调用受管工具');
          error.code = 'APPROVAL_REQUIRED';
          throw error;
        }
      }
    }
  });
  const dispatcher = createManagedDispatcher({ tools, registry, authorize, namespace });

  function respond(id, result) { emit({ jsonrpc: '2.0', id, result }); }
  function protocolError(id, code, message) { emit({ jsonrpc: '2.0', id, error: { code, message } }); }

  async function handle(line) {
    if (Buffer.byteLength(line, 'utf8') > MAX_FRAME) {
      protocolError(null, -32001, 'frame exceeds managed protocol limit');
      return;
    }
    let frame;
    try { frame = JSON.parse(line); }
    catch { protocolError(null, -32700, 'Invalid JSON'); return; }
    if (!frame || frame.jsonrpc !== '2.0' || !Object.prototype.hasOwnProperty.call(frame, 'id')) {
      protocolError(null, -32600, 'Invalid JSON-RPC request'); return;
    }
    try {
      switch (frame.method) {
        case 'managed/hello':
          respond(frame.id, { protocol: MANAGED_PROTOCOL, namespace, canExecute: true });
          break;
        case 'managed/request':
          respond(frame.id, await dispatcher.dispatch(frame.params));
          break;
        case 'managed/cancel':
          respond(frame.id, dispatcher.cancel(frame.params?.operationId));
          break;
        case 'ping':
          respond(frame.id, { pong: true });
          break;
        default:
          protocolError(frame.id, -32601, 'Unknown method');
      }
    } catch {
      // 不把堆栈、凭据、Host 路径写入 Core/Agent 可见响应。
      protocolError(frame.id, -32603, 'Managed host internal error');
    }
  }

  const stdin = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  stdin.on('line', (line) => { void handle(line); });
  stdin.on('close', () => { process.exitCode = 0; });
  process.stderr.write('[agentos-managed] ready\n');
}

main().catch(() => {
  process.stderr.write('[agentos-managed] startup denied: Core launcher configuration missing or invalid\n');
  process.exitCode = 1;
});
