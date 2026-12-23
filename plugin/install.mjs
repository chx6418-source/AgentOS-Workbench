#!/usr/bin/env node
// AgentOS 插件 —— 多目标安装器。
//
// 把本插件的 MCP server 注册进不同的 agent 软件；每个目标只管理自己的条目，
// 幂等（重复执行无变化），写前备份，--uninstall 只删自己注册的内容，
// 绝不触碰其它条目（与鲸桥 setup-dsh 的"只覆盖自己拥有文件"纪律一致）。
//
// 目标：
//   dsh      —— CetaMesh Desktop（DSH）：~/.dsh/profiles/<profile>/cordis.patch.yml 标记块
//   claude   —— Claude Desktop：claude_desktop_config.json 的 mcpServers.agentos
//   codex    —— Codex CLI：~/.codex/config.toml 的 [mcp_servers.agentos] 标记块
//   generic  —— 打印通用 MCP 配置片段（任何 MCP 客户端手工注册用）
//   all      —— 依次执行 dsh + claude + codex
//
// 用法：
//   node install.mjs [--target dsh|claude|codex|generic|all] [--profile web]
//        [--dsh-home <dir>] [--uninstall] [--dry-run] [--home <AGENTOS_HOME>]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)));
const SERVER_ENTRY = path.join(PLUGIN_ROOT, 'server', 'index.mjs');
const MARK_BEGIN = '# === agentos MCP BEGIN ===';
const MARK_END = '# === agentos MCP END ===';
const SERVER_ID = 'mcp-agentos';
const TOOL_CALL_TIMEOUT_MS = 900_000;

// ------------------------------------------------------------ 公共

function log(message) {
  process.stdout.write(`${message}\n`);
}

function warn(message) {
  process.stderr.write(`! ${message}\n`);
}

function yamlSingleQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function backupFile(file) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backup = `${file}.agentos-bak-${stamp}`;
  fs.copyFileSync(file, backup);
  return backup;
}

function serverCommandArgs({ home }) {
  // command 固定 process.execPath（node）；AGENTOS_HOME 仅在用户显式指定时写入
  const args = [SERVER_ENTRY];
  return { command: process.execPath, args };
}

function envConfig({ home, allowUnmanagedRoot = false, envId, transferRoot }) {
  const env = {};
  if (home) env.AGENTOS_HOME = path.resolve(home);
  if (allowUnmanagedRoot) env.AGENTOS_UNMANAGED_ALLOW_ROOT = '1';
  if (envId) env.AGENTOS_ALLOWED_ENV_IDS = envId;
  if (transferRoot) env.AGENTOS_TRANSFER_ROOT = transferRoot;
  return Object.keys(env).length ? env : null;
}

// ------------------------------------------------------------ dsh（cordis.patch.yml）

function buildDshBlock({ profileCommandArgs, home, allowUnmanagedRoot, envId, transferRoot }) {
  const { command, args } = profileCommandArgs;
  const lines = [
    MARK_BEGIN,
    '- insert:',
    `    - id: ${SERVER_ID}`,
    "      name: '@deepseek-ai/dsh-mcp-client'",
    '      config:',
    '        serverName: agentos',
    '        transport: stdio',
    `        command: ${yamlSingleQuote(command)}`,
    '        args:',
    ...args.map((arg) => `          - ${yamlSingleQuote(arg)}`),
    `        toolCallTimeoutMs: ${TOOL_CALL_TIMEOUT_MS}`
  ];
  const env = envConfig({ home, allowUnmanagedRoot, envId, transferRoot });
  if (env) lines.push(`        env:`, ...Object.entries(env).map(([key, value]) => `          ${key}: ${yamlSingleQuote(value)}`));
  lines.push(MARK_END);
  return `${lines.join('\n')}\n`;
}

function extractBlock(text) {
  const begin = text.indexOf(MARK_BEGIN);
  const end = text.indexOf(MARK_END);
  if (begin < 0 && end < 0) return null;
  if (begin < 0 || end < 0 || end < begin) {
    throw new Error('cordis.patch.yml 里 agentos 标记块不完整（只有 BEGIN 或只有 END），请手工修复');
  }
  return { begin, end: end + MARK_END.length };
}

function installDsh({ dshHome, profile, home, dryRun, allowUnmanagedRoot, envId, transferRoot }) {
  const patchFile = path.join(dshHome, 'profiles', profile, 'cordis.patch.yml');
  if (!fs.existsSync(patchFile)) {
    warn(`未找到 ${patchFile}：请先完成 CetaMesh Desktop 的 DSH 集成（setup-dsh），或用 --dsh-home 指定。`);
    return { changed: false, skipped: true };
  }
  const original = fs.readFileSync(patchFile, 'utf8');
  const block = buildDshBlock({ profileCommandArgs: serverCommandArgs({ home }), home, allowUnmanagedRoot, envId, transferRoot });
  let next;
  const existing = extractBlock(original);
  if (existing) {
    next = original.slice(0, existing.begin) + block.trimEnd() + original.slice(existing.end);
  } else {
    const base = original.endsWith('\n') || original.length === 0 ? original : `${original}\n`;
    next = `${base}\n${block}`;
  }
  const changed = next !== original;
  if (changed && !dryRun) {
    const backup = backupFile(patchFile);
    fs.writeFileSync(patchFile, next, 'utf8');
    log(`  dsh：已${existing ? '更新' : '追加'} agentos MCP 块 → ${patchFile}（备份 ${path.basename(backup)}）`);
  } else {
    log(`  dsh：${changed ? '（dry-run）将更新' : '已是最新'} ${patchFile}`);
  }
  return { changed, file: patchFile };
}

function uninstallDsh({ dshHome, profile, dryRun }) {
  const patchFile = path.join(dshHome, 'profiles', profile, 'cordis.patch.yml');
  if (!fs.existsSync(patchFile)) return { changed: false };
  const original = fs.readFileSync(patchFile, 'utf8');
  const existing = extractBlock(original);
  if (!existing) {
    log(`  dsh：未发现 agentos 标记块（无操作）`);
    return { changed: false };
  }
  let next = original.slice(0, existing.begin) + original.slice(existing.end);
  next = next.replace(/\n{3,}$/, '\n'); // 移除块后收敛文件尾部多余空行
  const changed = next !== original;
  if (changed && !dryRun) {
    const backup = backupFile(patchFile);
    fs.writeFileSync(patchFile, next, 'utf8');
    log(`  dsh：已移除 agentos MCP 块（备份 ${path.basename(backup)}）`);
  } else {
    log(`  dsh：${changed ? '（dry-run）将移除' : '无变化'}`);
  }
  return { changed };
}

// ------------------------------------------------------------ claude（claude_desktop_config.json）

function claudeConfigPath() {
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Claude', 'claude_desktop_config.json');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
  }
  return path.join(os.homedir(), '.config', 'Claude', 'claude_desktop_config.json');
}

function installClaude({ home, dryRun, allowUnmanagedRoot, envId, transferRoot }) {
  const configFile = claudeConfigPath();
  let config = {};
  if (fs.existsSync(configFile)) {
    try {
      config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    } catch (error) {
      throw new Error(`Claude 配置解析失败（未改动）：${configFile}（${error.message}）`);
    }
  }
  if (!config.mcpServers || typeof config.mcpServers !== 'object') config.mcpServers = {};
  const { command, args } = serverCommandArgs({ home });
  const entry = { command, args };
  const env = envConfig({ home, allowUnmanagedRoot, envId, transferRoot });
  if (env) entry.env = env;
  const before = JSON.stringify(config.mcpServers.agentos ?? null);
  const after = JSON.stringify(entry);
  if (before === after) {
    log(`  claude：已是最新 ${configFile}`);
    return { changed: false };
  }
  if (before !== 'null' && !dryRun) log(`  claude：覆盖已有的 agentos 条目（保留其它 mcpServers）`);
  config.mcpServers.agentos = entry;
  if (!dryRun) {
    fs.mkdirSync(path.dirname(configFile), { recursive: true });
    if (fs.existsSync(configFile)) backupFile(configFile);
    fs.writeFileSync(configFile, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
    log(`  claude：已写入 agentos → ${configFile}`);
  } else {
    log(`  claude：（dry-run）将写入 ${configFile}`);
  }
  return { changed: true, file: configFile };
}

function uninstallClaude({ dryRun }) {
  const configFile = claudeConfigPath();
  if (!fs.existsSync(configFile)) return { changed: false };
  let config;
  try {
    config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  } catch (error) {
    warn(`Claude 配置解析失败（未改动）：${configFile}（${error.message}）`);
    return { changed: false };
  }
  if (!config.mcpServers || !Object.prototype.hasOwnProperty.call(config.mcpServers, 'agentos')) {
    log('  claude：没有 agentos 条目（无操作）');
    return { changed: false };
  }
  delete config.mcpServers.agentos;
  if (!dryRun) {
    backupFile(configFile);
    fs.writeFileSync(configFile, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
    log(`  claude：已移除 agentos（其它 mcpServers 保留）`);
  }
  return { changed: true };
}

// ------------------------------------------------------------ codex（config.toml）

function codexConfigPath() {
  return path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'config.toml');
}

function buildCodexBlock({ home, allowUnmanagedRoot, envId, transferRoot }) {
  const { command, args } = serverCommandArgs({ home });
  const env = envConfig({ home, allowUnmanagedRoot, envId, transferRoot }) || {};
  const lines = [
    MARK_BEGIN,
    '[mcp_servers.agentos]',
    `command = ${JSON.stringify(command)}`,
    `args = ${JSON.stringify(args)}`,
    'tool_timeout_sec = 900'
  ];
  if(envId)lines.push('enabled_tools = ["agentos_status", "agentos_env_list", "agentos_control_status", "agentos_runtime_status", "agentos_exec", "agentos_read_file", "agentos_write_file", "agentos_list_files", "agentos_upload_file", "agentos_download_file", "agentos_desktop_open", "agentos_desktop_screenshot", "agentos_desktop_input", "agentos_env_start", "agentos_env_stop", "agentos_env_logs"]');
  if (Object.keys(env).length) {
    lines.push('[mcp_servers.agentos.env]');
    for (const [key,value] of Object.entries(env)) lines.push(`${key} = ${JSON.stringify(String(value))}`);
  }
  lines.push(MARK_END);
  return lines.join('\n');
}

function installCodex({ home, dryRun, allowUnmanagedRoot, envId, transferRoot }) {
  const configFile = codexConfigPath();
  const original = fs.existsSync(configFile) ? fs.readFileSync(configFile, 'utf8') : '';
  const block = buildCodexBlock({ home, allowUnmanagedRoot, envId, transferRoot });
  const begin = original.indexOf(MARK_BEGIN);
  const end = original.indexOf(MARK_END);
  let next;
  if (begin >= 0 && end >= 0 && end > begin) {
    next = original.slice(0, begin) + block + original.slice(end + MARK_END.length);
  } else if (begin >= 0 || end >= 0) {
    throw new Error(`codex 配置里 agentos 标记块不完整：${configFile}，请手工修复`);
  } else {
    if(/^\s*\[mcp_servers\.agentos(?:\]|\.)/m.test(original))throw new Error('已有未归属本安装器的 agentos 配置；未覆盖，请先核对');
    const base = original.endsWith('\n') || original.length === 0 ? original : `${original}\n`;
    next = `${base}\n${block}\n`;
  }
  const changed = next !== original;
  if (changed && !dryRun) {
    fs.mkdirSync(path.dirname(configFile), { recursive: true });
    if (fs.existsSync(configFile)) backupFile(configFile);
    fs.writeFileSync(configFile, next, 'utf8');
    log(`  codex：已${begin >= 0 ? '更新' : '追加'} agentos → ${configFile}`);
  } else {
    log(`  codex：${changed ? '（dry-run）将更新' : '已是最新'} ${configFile}`);
  }
  return { changed, file: configFile };
}

function uninstallCodex({ dryRun }) {
  const configFile = codexConfigPath();
  if (!fs.existsSync(configFile)) return { changed: false };
  const original = fs.readFileSync(configFile, 'utf8');
  const begin = original.indexOf(MARK_BEGIN);
  const end = original.indexOf(MARK_END);
  if (begin < 0 || end < 0) {
    log('  codex：没有 agentos 标记块（无操作）');
    return { changed: false };
  }
  const next = original.slice(0, begin) + original.slice(end + MARK_END.length);
  if (!dryRun) {
    backupFile(configFile);
    fs.writeFileSync(configFile, next, 'utf8');
    log('  codex：已移除 agentos 标记块');
  }
  return { changed: true };
}

// ------------------------------------------------------------ generic（打印片段）

function printGeneric({ home, allowUnmanagedRoot, envId, transferRoot }) {
  const { command, args } = serverCommandArgs({ home });
  const env = envConfig({ home, allowUnmanagedRoot, envId, transferRoot });
  log('\n通用 MCP 客户端注册片段（stdIO 传输；字段名以各客户端文档为准）：\n');
  log(JSON.stringify({
    command,
    args,
    ...(env ? { env } : {})
  }, null, 2));
  log('\nClaude Code / Cline / Cursor / 其它 MCP 客户端：使用上面的完整 JSON，保留 command、args 和 env（包括管理员权限、虚拟机范围与交换目录）。\n');
}

// ------------------------------------------------------------ 入口

function parseArgs(argv) {
  const options = { target: 'dsh', profile: 'web', uninstall: false, dryRun: false, home: null, dshHome: null, allowUnmanagedRoot: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--target') options.target = String(argv[++i] || 'dsh');
    else if (arg === '--profile') options.profile = String(argv[++i] || 'web');
    else if (arg === '--dsh-home') options.dshHome = path.resolve(String(argv[++i]));
    else if (arg === '--home') options.home = path.resolve(String(argv[++i]));
    else if (arg === '--env-id') {const id=argv[++i];if(!/^[a-z0-9][a-z0-9._-]{1,63}$/.test(id || ''))throw new Error('--env-id 无效');options.envId=[...new Set([...(options.envId?.split(',')||[]),id])].join(',');}
    else if (arg === '--transfer-root') {const value=argv[++i];if(!value || !path.isAbsolute(value))throw new Error('--transfer-root 需要完整路径');options.transferRoot=path.resolve(value);}
    else if (arg === '--uninstall') options.uninstall = true;
    else if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--allow-unmanaged-root') options.allowUnmanagedRoot = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`未知参数：${arg}`);
  }
  return options;
}

/** 各目标注册状态（控制台设置页用）：只读探测，不做任何修改。 */
export function registrationStatus({ dshHome = null, profile = 'web' } = {}) {
  function hasMarker(text) { return text.includes(MARK_BEGIN) && text.includes(MARK_END); }
  const patchFile = path.join(dshHome || process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'profiles', profile, 'cordis.patch.yml');
  let dsh = { registered: false, file: patchFile };
  try { dsh.registered = hasMarker(fs.readFileSync(patchFile, 'utf8')); } catch { /* 未安装即未注册 */ }

  const claudeFile = claudeConfigPath();
  let claude = { registered: false, file: claudeFile };
  try {
    const config = JSON.parse(fs.readFileSync(claudeFile, 'utf8'));
    claude.registered = Boolean(config && config.mcpServers && config.mcpServers.agentos);
  } catch { /* 未安装或未注册 */ }

  const codexFile = codexConfigPath();
  let codex = { registered: false, file: codexFile };
  try { codex.registered = hasMarker(fs.readFileSync(codexFile, 'utf8')); } catch { /* 同上 */ }

  return { dsh, claude, codex };
}

/** 可编程入口：cli.mjs 的 install 子命令直接复用。 */
export function runInstaller(argv) {
  const options = parseArgs(argv);
  if (options.help) {
    log('AgentOS MCP 插件安装器：--target dsh|claude|codex|generic|all [--uninstall] [--dry-run] [--profile web] [--dsh-home <dir>] [--home <AGENTOS_HOME>] [--allow-unmanaged-root] [--env-id <id> 可重复] [--transfer-root <完整路径>]');
    return 0;
  }
  if (!fs.existsSync(SERVER_ENTRY)) throw new Error(`插件损坏：找不到 ${SERVER_ENTRY}`);
  const dshHome = options.dshHome || process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  const targets = options.target === 'all' ? ['dsh', 'claude', 'codex'] : [options.target];
  let anyChanged = false;

  for (const target of targets) {
    if (target === 'generic') {
      printGeneric(options);
      continue;
    }
    if (target === 'dsh') {
      const result = options.uninstall
        ? uninstallDsh({ dshHome, profile: options.profile, dryRun: options.dryRun })
        : installDsh({ ...options, dshHome });
      anyChanged = anyChanged || result.changed;
      continue;
    }
    if (target === 'claude') {
      const result = options.uninstall ? uninstallClaude({ dryRun: options.dryRun }) : installClaude(options);
      anyChanged = anyChanged || result.changed;
      continue;
    }
    if (target === 'codex') {
      const result = options.uninstall ? uninstallCodex({ dryRun: options.dryRun }) : installCodex({ home: options.home, dryRun: options.dryRun, allowUnmanagedRoot: options.allowUnmanagedRoot,envId:options.envId,transferRoot:options.transferRoot });
      anyChanged = anyChanged || result.changed;
      continue;
    }
    throw new Error(`未知目标：${target}（可用：dsh | claude | codex | generic | all）`);
  }

  if (options.uninstall) log('卸载完成。已运行中的 agent 软件需要重启才会失去本插件工具。');
  else log(`完成${anyChanged ? '' : '（无变化）'}。重启对应 agent 软件后，agent 即可用 agentos_* 工具。`);
  return 0;
}

// 直接执行（node install.mjs …）时才作为入口运行；被 import 时不产生副作用
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = runInstaller(process.argv.slice(2));
}
