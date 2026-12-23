#!/usr/bin/env node
// 合同/打包自检：只处理临时目录中的文件，严禁真实沙箱资源操作。
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const required = ['cetamesh.plugin.json', 'agentos.system.json', 'categories.json', 'contracts/agentos-managed-v1.json',
  'vendor/tigervnc/vncviewer64-1.16.2.exe', 'vendor/tigervnc/LICENCE.TXT', 'vendor/tigervnc/README.md',
  'CHANGELOG.md', 'LICENSE', 'docs/SECURITY-AND-ACCEPTANCE.md', 'docs/REAL-ENVIRONMENT-2026-11-07.md', 'docs/THEMES-AND-STORAGE-2026-11-07.md', 'docs/ANDROID-SUPPORT.md', 'docs/IOS-SUPPORT.md', 'docs/STANDARD-AND-MOBILE-2026-11-07.md', 'scripts/package.mjs'];
for (const file of required) assert.equal(fs.existsSync(path.join(ROOT, file)), true, `missing ${file}`);

const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'agentos.system.json'), 'utf8'));
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const marketplace = JSON.parse(fs.readFileSync(path.join(ROOT, 'cetamesh.plugin.json'), 'utf8'));
assert.equal(marketplace.id, 'agentos');
assert.equal(marketplace.name, 'AgentOS');
assert.equal(marketplace.version, pkg.version);
assert.equal(marketplace.entry, 'server/index.mjs');
assert.equal(marketplace.compatibility.cetamesh, '>=0.1.0');
assert.deepEqual([...marketplace.permissions].sort(), ['filesystem.read', 'filesystem.write', 'network', 'shell', 'tasks']);
const contract = JSON.parse(fs.readFileSync(path.join(ROOT, 'contracts/agentos-managed-v1.json'), 'utf8'));
assert.equal(manifest.version, pkg.version);
assert.equal(manifest.status, 'proposal-requires-host-loader', 'must not claim a compatible native loader');
assert.equal(manifest.managed.protocol, 'cetamesh.agentos.managed.v1');
assert.equal(manifest.managed.entry, 'server/managed/stdio.mjs');
assert.equal(manifest.standalone.entry, 'server/index.mjs');
assert.equal(contract.additionalProperties, false);
assert.ok(contract.properties.capability.enum.includes('agentos.exec'));
assert.equal(fs.existsSync(path.join(ROOT, 'extension.json')), false,
  'do not bypass Extension v1 permission restrictions by shipping an extension manifest');
assert.ok(!JSON.stringify(manifest).includes('"shell"'), 'do not claim Extension v1 shell privileges');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentos-package-test-'));
const zip = path.join(temp, 'agentos-test.zip');
const packed = spawnSync(process.execPath, [path.join(ROOT, 'scripts/package.mjs'), '--output', zip], {
  cwd: ROOT, encoding: 'utf8', timeout: 30_000
});
assert.equal(packed.status, 0, `packaging failed: ${packed.error?.message || packed.stderr || packed.stdout}`);
assert.equal(fs.existsSync(zip), true);
const sumFile = `${zip}.sha256`;
const sum = fs.readFileSync(sumFile, 'utf8').split(' ')[0];
assert.equal(sum, crypto.createHash('sha256').update(fs.readFileSync(zip)).digest('hex'));
const repeated = spawnSync(process.execPath, [path.join(ROOT, 'scripts/package.mjs'), '--output', zip], {
  cwd: ROOT, encoding: 'utf8', timeout: 30_000
});
assert.notEqual(repeated.status, 0, 'packaging overwrote an existing deliverable');
assert.match(repeated.stderr, /refusing to overwrite existing deliverable/);
assert.equal(crypto.createHash('sha256').update(fs.readFileSync(zip)).digest('hex'), sum);
const listed = spawnSync(process.platform === 'win32' ? 'tar.exe' : 'unzip',
  process.platform === 'win32' ? ['-tf', zip] : ['-Z', '-1', zip], { encoding: 'utf8', windowsHide: true });
assert.equal(listed.status, 0);
const entries = listed.stdout.trim().split(/\r?\n/);
// The marketplace only recognizes a manifest at ZIP root; no enclosing folder.
const prefix = '';
assert.ok(entries.includes('cetamesh.plugin.json'), 'marketplace manifest missing from ZIP root');
assert.ok(!entries.some((entry) => entry.startsWith(`cetamesh-agentos-plugin-${pkg.version}/`)), 'release has an enclosing folder');
for (const name of required) assert.ok(entries.includes(`${prefix}${name}`), `archive missing ${name}`);
for (const name of ['server/index.mjs', 'server/managed/stdio.mjs', 'test/run.mjs',
  'server/managed/schema.mjs', 'console-rs/Cargo.toml', 'AgentOSConsole.exe']) {
  assert.ok(entries.includes(`${prefix}${name}`), `archive missing ${name}`);
}
for (const entry of entries) {
  assert.ok(!path.isAbsolute(entry) && !entry.split('/').includes('..'), `unsafe archive entry: ${entry}`);
  assert.ok(!/(?:^|\/)\.git(?:\/|$)|(?:^|\/)node_modules\/|(?:^|\/)dist\/|(?:^|\/)__pycache__(?:\/|$)|registry\.json$|console\.json$|\.(pyc|qcow2|vhdx?|iso|img|tar)$|(?:^|\/)engine\.log$|(?:^|\/)\.env$/i.test(entry),
    `archive includes runtime data, secrets or large guest images: ${entry}`);
}
const extracted = path.join(temp, 'extracted');
fs.mkdirSync(extracted);
const unpacked = spawnSync(process.platform === 'win32' ? 'tar.exe' : 'unzip',
  process.platform === 'win32' ? ['-xf', zip, '-C', extracted] : ['-q', zip, '-d', extracted],
  { encoding: 'utf8', windowsHide: true });
assert.equal(unpacked.status, 0, unpacked.stderr);
const sums = fs.readFileSync(path.join(extracted, prefix, 'SHA256SUMS'), 'utf8').trim().split(/\r?\n/);
for (const line of sums) {
  const [expected, member] = line.split('  ');
  assert.match(expected, /^[a-f0-9]{64}$/);
  assert.ok(member && !member.includes('..') && !path.isAbsolute(member));
  const actual = crypto.createHash('sha256').update(fs.readFileSync(path.join(extracted, prefix, member))).digest('hex');
  assert.equal(actual, expected, `member hash mismatch: ${member}`);
}
assert.equal(sums.length, entries.filter((name) => !name.endsWith('/') && name !== 'SHA256SUMS').length);
process.stdout.write(`  PASS package: descriptor, contract, license, ZIP contents and SHA-256 (${entries.length} entries)\n`);
