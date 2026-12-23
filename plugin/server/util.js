// AgentOS 插件 —— 共享工具层。
//
// 设计约束（对应插件 README 的自包含承诺）：
//   - 零 npm 依赖，只用 Node 内置模块（>=18，用到内置 fetch）；
//   - 所有子进程执行一律 argv 数组 + windowsHide + 不经 shell 拼接；
//   - JSON 落盘一律原子写（临时名 + rename 有界重试），损坏一律 fail-closed；
//   - 多 agent 软件可能同时拉起多个 server 进程，注册表变更必须串行（withLock）。
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import http from 'node:http';

export function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

/** Quote a literal Guest POSIX shell argument; JSON double quotes permit $()/backtick expansion. */
export function quoteGuestPath(value) {
  if (typeof value !== 'string' || value.includes('\0')) throw fail('INVALID_PATH', 'Guest 路径无效');
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

// ------------------------------------------------------------ JSON 文件 I/O

/** 读 JSON：BOM 剥离；缺失 → NOT_FOUND，损坏 → CORRUPT。不猜默认值。 */
export function readJsonFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') throw fail('NOT_FOUND', `文件不存在：${file}`);
    throw fail('READ_FAILED', `读取失败：${file}（${error.message}）`);
  }
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (error) {
    throw fail('CORRUPT', `JSON 解析失败：${file}（${error.message}）`);
  }
}

const RENAME_RETRY_DELAYS = [25, 50, 100, 200, 400];

/** 原子写 JSON：crypto 随机临时名 + fsync + rename；Windows rename 被占用时有界重试。 */
export function writeJsonAtomic(file, value) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const staging = path.join(dir, `.${path.basename(file)}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  try {
    fs.writeFileSync(staging, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    try {
      const fd = fs.openSync(staging, 'r');
      try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    } catch {
      // fsync 在部分文件系统/句柄上不可用；不影响原子替换语义，best-effort 刷盘
    }
    for (const delay of RENAME_RETRY_DELAYS) {
      try {
        fs.renameSync(staging, file);
        return;
      } catch (error) {
        const retryable = error && (error.code === 'EPERM' || error.code === 'EACCES');
        if (!retryable) throw error;
        // Windows 上目标被并发读取/杀毒扫描短暂占用：按项目惯例做有界重试而非立即失败
        const until = Date.now() + delay;
        while (Date.now() < until) { /* busy-wait 短退避 */ }
      }
    }
    fs.renameSync(staging, file);
  } finally {
    try { fs.unlinkSync(staging); } catch { /* 已 rename 成功时临时文件不存在，正常 */ }
  }
}

// ------------------------------------------------------------ 锁（多 server 进程并发）

const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 10_000;

/**
 * 文件锁：O_EXCL 独占创建 + 内容记录持有者 + 过期接管 + 有界等待。
 * 用途：多个 agent 软件同时操作注册表时串行化"读-改-写"。
 */
export async function withLock(lockFile, fn) {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  const deadline = Date.now() + LOCK_WAIT_MS;
  let fd = null;
  for (;;) {
    try {
      fd = fs.openSync(lockFile, 'wx');
      break;
    } catch (error) {
      if (!error || error.code !== 'EEXIST') throw error;
      let stale = false;
      try {
        const stat = fs.statSync(lockFile);
        stale = Date.now() - stat.mtimeMs > LOCK_STALE_MS;
      } catch {
        stale = true; // 刚被释放
      }
      if (stale) {
        try { fs.unlinkSync(lockFile); } catch { /* 对端刚删掉；下一轮重抢 */ }
        continue;
      }
      if (Date.now() >= deadline) {
        throw fail('LOCK_TIMEOUT', `注册表锁等待超时：${lockFile}（可能有其它 agent 进程正在操作）`);
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  try {
    fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
    return await fn();
  } finally {
    try { fs.closeSync(fd); } finally { try { fs.unlinkSync(lockFile); } catch { /* 已被过期接管者删除 */ } }
  }
}

// ------------------------------------------------------------ 子进程执行

/**
 * 执行外部命令。argv 数组、不经 shell；stdout/stderr 有界截断（防日志爆炸）。
 * 返回 { code, stdout, stderr }；进程无法启动（ENOENT）→ fail('TOOL_MISSING')。
 */
export function run(argv, { cwd, timeoutMs = 30_000, input = null, env, encoding = 'utf8', maxOutputBytes = 512 * 1024 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(argv[0], argv.slice(1), {
      cwd,
      env,
      windowsHide: true,
      shell: false,
      stdio: [input === null ? 'ignore' : 'pipe', 'pipe', 'pipe']
    });
    const CAP = Number.isSafeInteger(maxOutputBytes)?Math.max(1024,Math.min(maxOutputBytes,8*1024*1024)):512*1024;
    const cap = (buf, chunk) => (buf.length < CAP ? (buf + chunk).slice(0,CAP) : buf);
    let stdout = '';
    let stderr = '';
    let timer = null;
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        try { child.kill(); } catch { /* 进程可能刚退出 */ }
        finish({ code: -1, stdout, stderr, timedOut: true });
      }, timeoutMs);
    }
    child.stdout.setEncoding(encoding);
    child.stderr.setEncoding(encoding);
    child.stdout.on('data', (chunk) => { stdout = cap(stdout, String(chunk)); });
    child.stderr.on('data', (chunk) => { stderr = cap(stderr, String(chunk)); });
    child.on('error', (error) => {
      const code = error && error.code === 'ENOENT' ? 'TOOL_MISSING' : 'SPAWN_FAILED';
      finish({ code, stdout, stderr: stderr + String(error.message), missing: code === 'TOOL_MISSING' });
    });
    child.on('close', (code) => finish({ code: code === null ? -1 : code, stdout, stderr }));
    if (input !== null) {
      child.stdin.on('error', () => { /* 对端提前关闭：结果以 close 为准 */ });
      child.stdin.end(input);
    }
  });
}

/** 期望成功的执行；非零/缺失 → 抛 RUN_FAILED（带 stderr 尾部）。 */
export async function runOk(argv, opts = {}) {
  const result = await run(argv, opts);
  if (result.missing) throw fail('TOOL_MISSING', `找不到可执行文件：${argv[0]}`);
  if (result.code !== 0) {
    const tail = String(result.stderr || result.stdout || '').trim().split('\n').slice(-6).join('\n');
    throw fail('RUN_FAILED', `命令失败（${argv[0]} 退出码 ${result.code}）：${tail}`);
  }
  return result;
}

/** PATH 探测：返回绝对路径或 null（Windows 尊重 PATHEXT）。 */
export function which(command) {
  const dirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  if (process.platform === 'win32') {
    const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
    if (/^qemu-(system-[a-z0-9_]+|img)$/.test(command)) dirs.push(path.join(programFiles, 'qemu'));
    if (command === 'docker') dirs.push(path.join(programFiles, 'Docker', 'Docker', 'resources', 'bin'));
    if (['ssh', 'ssh-keygen', 'sftp'].includes(command)) dirs.push(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'OpenSSH'));
  }
  const exts = process.platform === 'win32'
    ? [...(path.extname(command) ? [''] : []), ...String(process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';').filter(Boolean)]
    : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, command + ext.toLowerCase());
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {
        // 该候选不可用，继续找下一个
      }
    }
  }
  return null;
}

/** 探测一个空闲 TCP 端口（QEMU hostfwd 用）。竞态窗口存在，仅作起步值。 */
export function findFreePort(host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, host, () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

// ------------------------------------------------------------ 下载与校验

export async function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function parseChecksumList(text, filename, algorithm) {
  // 两种行格式：
  //   <hash> *?<filename>          —— Debian SHA512SUMS / Ubuntu SHA256SUMS
  //   <ALGO> (<filename>) = <hash> —— Fedora CHECKSUM
  for (const line of String(text).split(/\r?\n/)) {
    const fedora = /^[A-Za-z0-9]+\s*\((.+?)\)\s*=\s*([0-9a-fA-F]{32,128})\s*$/.exec(line.trim());
    if (fedora) {
      if (fedora[1] === filename || fedora[1].endsWith(`/${filename}`)) {
        return fedora[2].toLowerCase();
      }
      continue;
    }
    const match = /^([0-9a-fA-F]{32,128})\s+\*?(.+)$/.exec(line.trim());
    if (!match) continue;
    const name = match[2].trim().replace(/^\*/, '');
    if (name === filename || name.endsWith(`/${filename}`) || name.endsWith(`\\${filename}`)) {
      return match[1].toLowerCase();
    }
  }
  throw fail('CHECKSUM_LIST_MISSING', `校验清单里没有 ${filename}（${algorithm}）`);
}

/**
 * 流式下载到文件：Range 断点续传 + 可选校验（pinned sha256 或 checksumUrl 清单）
 * + 网络类失败自动重试（默认 3 次，指数退避；校验不符不重试——那是源的问题不是网的问题）。
 * 校验失败删除产物并抛 CHECKSUM_MISMATCH（fail-closed，不留半可信镜像）。
 */
export async function downloadToFile(url, dest, options = {}) {
  const attempts = Math.max(1, Number(options.attempts) || 3);
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await downloadOnce(url, dest, options);
    } catch (error) {
      lastError = error;
      const retryable = error && ['DOWNLOAD_FAILED', 'SIZE_MISMATCH', 'CHECKSUM_FETCH_FAILED'].includes(error.code);
      if (!retryable || attempt === attempts) throw error;
      await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** (attempt - 1)));
    }
  }
  throw lastError;
}

let downloadProxyConfigured = false;
function configureDownloadProxy(url) {
  if (!/^https?:/i.test(url) || downloadProxyConfigured) return;
  if (process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy) {
    if (typeof http.setGlobalProxyFromEnv !== 'function') {
      throw fail('PROXY_RUNTIME_UNSUPPORTED', '当前网络设置了代理；请使用 Node.js 24.14+ 以启用系统代理下载');
    }
    // Preserve the Owner's proxy settings, but never send local console tokens through a proxy.
    const noProxy = [process.env.no_proxy || process.env.NO_PROXY, 'localhost', '127.0.0.1', '::1'].filter(Boolean).join(',');
    http.setGlobalProxyFromEnv({ ...process.env, NO_PROXY: noProxy, no_proxy: noProxy });
  }
  downloadProxyConfigured = true;
}

export async function verifyOfficialLocalImage(file, { url, checksumUrl, algorithm = 'sha256' }) {
  if (!checksumUrl || !/^https?:/i.test(url)) throw fail('CHECKSUM_REQUIRED', '本地云镜像需要对应系统的官方校验清单');
  configureDownloadProxy(checksumUrl);
  let response;
  try { response = await fetch(checksumUrl, { redirect: 'follow', signal: AbortSignal.timeout(30_000) }); }
  catch (error) { throw fail('CHECKSUM_FETCH_FAILED', `获取官方校验清单失败（${error.message}）`); }
  if (!response.ok) throw fail('CHECKSUM_FETCH_FAILED', `获取官方校验清单失败（HTTP ${response.status}）`);
  const filename = decodeURIComponent(new URL(url).pathname.split('/').at(-1));
  const expected = parseChecksumList(await response.text(), filename, algorithm);
  const actual = await hashFileWith(file, algorithm);
  if (actual !== expected) throw fail('CHECKSUM_MISMATCH', '本地镜像与所选系统的当前官方校验不符；原文件已保留，请选择匹配镜像或使用官方下载');
}

async function downloadOnce(url, dest, { sha256 = null, checksumUrl = null, algorithm = 'sha256', expectedSize = null, onProgress = null } = {}) {
  configureDownloadProxy(url);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  let offset = 0;
  try { offset = fs.statSync(dest).size; } catch { offset = 0; }
  let expectedDigest = sha256;
  async function officialDigest() {
    configureDownloadProxy(checksumUrl);
    let list;
    try {
      const response = await fetch(checksumUrl, { redirect: 'follow', signal: AbortSignal.timeout(30_000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      list = await response.text();
    } catch (error) {
      throw fail('CHECKSUM_FETCH_FAILED', `获取官方校验清单失败（${error.message}）`);
    }
    const name = /^https?:/i.test(url) ? decodeURIComponent(new URL(url).pathname.split('/').at(-1)) : path.basename(dest);
    return parseChecksumList(list, name, algorithm);
  }
  if (offset > 0 && (sha256 || checksumUrl)) {
    expectedDigest ||= await officialDigest();
    const actual = await hashFileWith(dest, sha256 ? 'sha256' : algorithm);
    if (actual === String(expectedDigest).toLowerCase()) {
      if (expectedSize && offset !== expectedSize) {
        throw fail('SIZE_MISMATCH', `缓存大小不符：期望 ${expectedSize}，实际 ${offset}（${url}）`);
      }
      return { path: dest, bytes: offset, resumed: false, cached: true };
    }
  }
  const headers = offset > 0 ? { Range: `bytes=${offset}-` } : {};
  let response;
  try {
    response = await fetch(url, { headers, redirect: 'follow', signal: AbortSignal.timeout(900_000) });
  } catch (error) {
    throw fail('DOWNLOAD_FAILED', `下载失败：${url}（${error.message}）`);
  }
  if (offset > 0 && response.status === 200) offset = 0; // 服务端不支持 Range，从头下
  if (!response.ok && response.status !== 206) {
    throw fail('DOWNLOAD_FAILED', `下载失败：${url}（HTTP ${response.status}）`);
  }
  const totalHeader = Number(response.headers.get('content-length') || 0);
  if(!response.body)throw fail('DOWNLOAD_FAILED',`下载响应没有内容：${url}`);
  const flags = offset > 0 ? 'a' : 'w';
  const out = fs.openSync(dest, flags);
  let received = offset;
  const iterator=response.body[Symbol.asyncIterator]();let completed=false;
  try {
    for (;;) {
      let next;
      try{next=await iterator.next();}
      catch(error){throw Object.assign(fail('DOWNLOAD_FAILED',`下载连接中断，已保留进度以便续传：${url}（${error.message}）`),{cause:error});}
      if(next.done){completed=true;break;}
      const chunk=next.value;
      fs.writeSync(out, chunk);
      received += chunk.length;
      if (onProgress) onProgress(received, totalHeader);
    }
  } finally {
    try{if(!completed)await iterator.return?.();}catch{/* Preserve the original transport or filesystem failure. */}
    fs.closeSync(out);
  }
  if (expectedSize && received !== expectedSize) {
    throw fail('SIZE_MISMATCH', `下载大小不符：期望 ${expectedSize}，实际 ${received}（${url}）`);
  }
  if (sha256) {
    const actual = await sha256File(dest);
    if (actual !== String(sha256).toLowerCase()) {
      fs.rmSync(dest, { force: true });
      throw fail('CHECKSUM_MISMATCH', `sha256 不符（${url}）：期望 ${sha256}，实际 ${actual}`);
    }
  } else if (checksumUrl) {
    const expected = expectedDigest || await officialDigest();
    const actual = await hashFileWith(dest, algorithm);
    if (actual !== expected) {
      fs.rmSync(dest, { force: true });
      throw fail('CHECKSUM_MISMATCH', `${algorithm} 不符（${url}）：期望 ${expected}，实际 ${actual}`);
    }
  }
  return { path: dest, bytes: received, resumed: offset > 0 };
}

async function hashFileWith(file, algorithm) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash(algorithm);
    const stream = fs.createReadStream(file);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}
