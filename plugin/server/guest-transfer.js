import fs from 'node:fs';
import path from 'node:path';
import {fail} from './util.js';

// Only explicit exchange-directory files are transferable, never arbitrary host paths.
export function transferHostPath(file, root, {download=false}={}) {
  if(!root || !file || !path.isAbsolute(file) || !path.isAbsolute(root)) throw fail('TRANSFER_PATH_DENIED','请先指定 AGENTOS_TRANSFER_ROOT，并使用该目录内的完整文件路径');
  const base=path.resolve(root), target=path.resolve(file), relative=path.relative(base,target);
  if(!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw fail('TRANSFER_PATH_DENIED','宿主文件不在专用验收交换目录中');
  // Refuse reparse-point traversal, including a link in the configured root's ancestors.
  for(let current=target;;current=path.dirname(current)){
    if(fs.existsSync(current) && fs.lstatSync(current).isSymbolicLink()) throw fail('TRANSFER_PATH_DENIED','交换路径不能经过符号链接或目录联接');
    if(path.dirname(current)===current)break;
  }
  if(download){
    if(fs.existsSync(target))throw fail('TRANSFER_EXISTS','下载目标已存在；请使用新的文件名以保留已有结果');
    if(!fs.existsSync(path.dirname(target)))throw fail('TRANSFER_PATH_DENIED','请先创建交换目录中的目标父文件夹');
  } else if(!fs.existsSync(target) || !fs.statSync(target).isFile())throw fail('TRANSFER_PATH_DENIED','上传来源必须是交换目录中的现有普通文件');
  return target;
}

export function sftpPath(value) {
  if(typeof value!=='string' || !value || /[\x00-\x1f\x7f"*?\[\]]/.test(value)) throw fail('INVALID_TRANSFER_PATH','传输路径包含控制符、引号或通配符');
  return `"${value.replaceAll('\\','/')}"`;
}
