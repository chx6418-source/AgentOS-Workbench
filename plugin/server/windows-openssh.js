// Pinned Microsoft-signed offline Guest package; never installed on the Host.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {fail} from './util.js';
const bundle=fileURLToPath(new URL('../vendor/openssh/',import.meta.url));
const filename='OpenSSH-Win64-v10.4.0.0.msi';
export const WINDOWS_OPENSSH_INSTALLER=path.join(bundle,filename);
export function readWindowsOpenSshInstaller(directory=bundle){
  try {
    if(fs.lstatSync(directory).isSymbolicLink())throw Error('linked bundle');
    const file=path.join(directory,filename),stat=fs.lstatSync(file);
    if(!stat.isFile()||stat.isSymbolicLink()||stat.size!==6889472)throw Error('invalid package');
    const content=fs.readFileSync(file);
    if(crypto.createHash('sha256').update(content).digest('hex')!=='788d8643464a01eb63640a2fd746f9ed23d106b5a901a35f88dc8cd40e446ac9')throw Error('digest mismatch');
    return {name:'OPENSSH.MSI',content};
  }catch{throw fail('OPENSSH_INSTALLER_INVALID','离线 Windows 连接组件缺失或校验失败，请恢复完整插件包后重试');}
}
