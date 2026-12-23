#!/usr/bin/env node
// 版本化候选 ZIP：仅复制明确允许的源码、文档和本轮构建的 Windows 控制台。
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const basename = `cetamesh-agentos-plugin-${version}`;
const outputArg = process.argv.indexOf('--output');
if (outputArg >= 0 && !process.argv[outputArg + 1]) throw new Error('--output requires a path');
const output = path.resolve(outputArg >= 0 ? process.argv[outputArg + 1] : path.join(ROOT, 'dist', `${basename}.zip`));
if (!output.endsWith('.zip')) throw new Error('output must end in .zip');
if (fs.existsSync(output) || fs.existsSync(`${output}.sha256`)) throw new Error(`refusing to overwrite existing deliverable: ${output}`);

const INCLUDE = [
  'package.json', 'README.md', 'CHANGELOG.md', 'LICENSE',
  'docs/NETWORK-ANALYSIS.md',
  'docs/PROJECT-API.md', 'client', 'examples/project-capture.mjs',
  'cetamesh.plugin.json', 'agentos.system.json', 'categories.json', 'AgentOSConsole.exe',
  'cli.mjs', 'ui.mjs', 'install.mjs', 'console.cmd', 'console.sh',
  'catalog/images.json', 'contracts/agentos-managed-v1.json',
  'docs/SECURITY-AND-ACCEPTANCE.md', 'docs/IMPLEMENTATION-2026-11-07.md', 'docs/CONSOLE-UX-2026-11-07.md', 'docs/REAL-ENVIRONMENT-2026-11-07.md', 'docs/THEMES-AND-STORAGE-2026-11-07.md', 'docs/ANDROID-SUPPORT.md', 'docs/IOS-SUPPORT.md', 'docs/STANDARD-AND-MOBILE-2026-11-07.md', 'scripts/package.mjs',
  'docs/LINUX-DESKTOP.md', 'docs/MARKETPLACE-PACKAGE.md', 'server', 'test', 'console-rs', 'vendor/tigervnc', 'vendor/qxl'
  , 'docs/CODEX-WINDOWS-CONNECTION.md', 'scripts/prepare-windows-connection.mjs', 'scripts/windows-connection-owner.mjs', 'scripts/windows-guest-setup.ps1'
  , 'docs/WINDOWS-AUTOMATIC-INSTALL.md', 'scripts/windows-auto-setup.ps1', 'scripts/windows-desktop-session.ps1', 'scripts/windows-private-store.ps1'
  , 'scripts/cpu-topology.ps1', 'scripts/windows-image-info.ps1', 'docs/GUEST-CONTROL-AND-RESOURCES.md', 'docs/runtime-metrics.md', 'scripts/windows-openssh.ps1', 'scripts/windows-logon-recovery.ps1', 'scripts/windows-desktop-host.cs', 'vendor/openssh'
];

const FORBIDDEN = /(?:^|\/)\.git(?:\/|$)|(?:^|\/)node_modules(?:\/|$)|(?:^|\/)target(?:\/|$)|(?:^|\/)dist(?:\/|$)|(?:^|\/)__pycache__(?:\/|$)|\.(pyc|qcow2|vhdx?|iso|img|tar|key|pem|log)$|(?:^|\/)(?:registry|console)\.json$|(?:^|\/)\.env$/i;
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentos-release-'));
const staged = path.join(temp, basename);
const members = [];

function copyApproved(relative) {
  if (relative.startsWith('.') || FORBIDDEN.test(relative)) throw new Error(`forbidden release path: ${relative}`);
  const source = path.join(ROOT, relative);
  const stat = fs.lstatSync(source);
  if (stat.isSymbolicLink()) throw new Error(`symlink not allowed in release: ${relative}`);
  if (stat.isDirectory()) {
    for (const name of fs.readdirSync(source).sort()) {
      if (name.startsWith('.') || FORBIDDEN.test(name)) continue;
      copyApproved(path.posix.join(relative, name));
    }
  } else if (stat.isFile()) {
    const target = path.join(staged, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
    members.push(relative);
  } else throw new Error(`not a regular release file: ${relative}`);
}

try {
  for (const item of INCLUDE) copyApproved(item);
  const hashes = members.sort().map((member) => {
    const digest = crypto.createHash('sha256').update(fs.readFileSync(path.join(staged, member))).digest('hex');
    return `${digest}  ${member}`;
  });
  fs.writeFileSync(path.join(staged, 'SHA256SUMS'), `${hashes.join('\n')}\n`);
  fs.mkdirSync(path.dirname(output), { recursive: true });
  const command = process.platform === 'win32' ? 'tar.exe' : 'zip';
  // Marketplace lookup is exact: cetamesh.plugin.json must be at ZIP root.
  // Passing explicit staged children also avoids a leading "./" in names.
  const roots = fs.readdirSync(staged).sort();
  const args = process.platform === 'win32' ? ['-a', '-cf', output, ...roots] : ['-q', '-X', '-r', output, ...roots];
  const zip = spawnSync(command, args, { cwd: staged, encoding: 'utf8', timeout: 120_000, windowsHide: true });
  if (zip.status !== 0) throw new Error(`zip failed: ${zip.error?.message || zip.stderr || zip.stdout}`);
  const digest = crypto.createHash('sha256').update(fs.readFileSync(output)).digest('hex');
  fs.writeFileSync(`${output}.sha256`, `${digest}  ${path.basename(output)}\n`);
  process.stdout.write(`${output}\nSHA-256: ${digest}\nFiles: ${members.length}\n`);
} finally {
  // 只删除 mkdtemp 生成的确定暂存目录；不会清理用户数据或覆盖旧包。
  fs.rmSync(temp, { recursive: true, force: true });
}
