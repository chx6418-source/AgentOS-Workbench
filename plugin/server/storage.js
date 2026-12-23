// Explicit standalone Owner storage choices. Managed capabilities never accept host paths.
import fs from 'node:fs';
import path from 'node:path';
import { fail, verifyOfficialLocalImage } from './util.js';

export function validateInstallParent(parent) {
  if (typeof parent !== 'string' || !parent.trim() || parent.includes('\0') || !path.isAbsolute(parent)
    || path.resolve(parent) === path.parse(path.resolve(parent)).root
    || (process.platform === 'win32' && /^(?:\\\\|\/\/)/.test(parent))) {
    throw fail('INVALID_INSTALL_DIR', '请选择本机磁盘上的完整安装文件夹路径，不能使用盘符根目录或网络路径');
  }
  const resolved = path.resolve(parent);
  let cursor = resolved;
  while (cursor !== path.dirname(cursor)) {
    if (fs.existsSync(cursor) && fs.lstatSync(cursor).isSymbolicLink()) throw fail('INVALID_INSTALL_DIR', '安装位置不能经过符号链接或目录联接');
    cursor = path.dirname(cursor);
  }
  return resolved;
}

export function createInstallStorage(parent, id) {
  const resolved = validateInstallParent(parent);
  if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9._-]{1,63}$/.test(id)) throw fail('INVALID_INSTALL_DIR', '电脑目录标识无效');
  fs.mkdirSync(resolved, { recursive: true });
  const root = path.join(resolved, id);
  try { fs.mkdirSync(root, { mode: 0o700 }); }
  catch (error) {
    if (error.code === 'EEXIST') throw fail('INSTALL_DIR_EXISTS', '这台电脑的安装目录已存在；不会覆盖其中的文件');
    throw error;
  }
  const paths = {};
  for (const name of ['images', 'disks', 'keys', 'logs']) {
    paths[name] = path.join(root, name); fs.mkdirSync(paths[name], { mode: 0o700 });
  }
  fs.writeFileSync(path.join(root, '.agentos-owned.json'), JSON.stringify({ id, version: 1 }), { flag: 'wx', mode: 0o600 });
  return { root, paths };
}

export async function copyVerifiedCloudImage(original, dest, source) {
  if (typeof original !== 'string' || !path.isAbsolute(original) || !fs.existsSync(original)
    || !fs.lstatSync(original).isFile() || fs.lstatSync(original).isSymbolicLink()) {
    throw fail('IMAGE_MISSING', '请选择已下载的本地云镜像文件（完整路径）');
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(original, dest, fs.constants.COPYFILE_EXCL);
  try {
    await verifyOfficialLocalImage(dest, source);
    return { path: dest, bytes: fs.statSync(dest).size, local: true, verified: true };
  } catch (error) {
    fs.rmSync(dest, { force: true });
    throw error;
  }
}
