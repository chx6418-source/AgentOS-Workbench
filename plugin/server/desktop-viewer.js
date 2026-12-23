// Owner-local desktop viewer. No credentials are returned to UI/MCP callers.
import fs from 'node:fs';
import crypto from 'node:crypto';
import net from 'node:net';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {fail} from './util.js';

export const VIEWER_SHA256='58396d99556026da6b906c9ed51ad6cb5c840cc3fb65e53653c52ca5a80bfad9';
const VIEWER=fileURLToPath(new URL('../vendor/tigervnc/vncviewer64-1.16.2.exe',import.meta.url));

async function waitForDisplay(port) {
  const deadline=Date.now()+7000;
  do {
    const ready=await new Promise(resolve=>{
      const socket=net.createConnection({host:'127.0.0.1',port});let settled=false;let banner='';
      const done=value=>{if(!settled){settled=true;socket.destroy();resolve(value);}};
      socket.setTimeout(500);
      socket.on('data',data=>{banner+=data.toString('ascii');if(banner.length>=4)done(banner.startsWith('RFB '));});
      socket.once('error',()=>done(false));socket.once('timeout',()=>done(false));socket.once('end',()=>done(false));
    });
    if(ready)return;
    await new Promise(resolve=>setTimeout(resolve,200));
  }while(Date.now()<deadline);
  throw fail('DISPLAY_UNREACHABLE','本机桌面通道尚未就绪；虚拟机继续运行，请稍后点击“打开桌面”重试');
}

export function createDesktopViewer({viewerPath=VIEWER,spawnImpl=spawn,waitImpl=waitForDisplay}={}) {
  function check() {
    let digest;
    try {if(fs.lstatSync(viewerPath).isSymbolicLink())throw Error('symlink');digest=crypto.createHash('sha256').update(fs.readFileSync(viewerPath)).digest('hex');}
    catch {throw fail('VIEWER_UNAVAILABLE','TigerVNC 查看器缺失，请恢复完整的插件包');}
    if(digest!==VIEWER_SHA256)throw fail('VIEWER_UNAVAILABLE','TigerVNC 文件校验失败，已阻止运行，请恢复完整的插件包');
  }
  return {
    check,
    async open(connection,{authorize=()=>true}={}) {
      if(!connection||Object.keys(connection).some(key=>!['port','password'].includes(key))||!Number.isInteger(connection.port)||connection.port<5901||connection.port>65535||!/^[a-zA-Z0-9_-]{8}$/.test(connection.password||''))throw fail('INVALID_DISPLAY','本机桌面连接信息无效');
      check();await waitImpl(connection.port);
      if(!authorize())throw fail('APPROVAL_REQUIRED','控制台管理权限已关闭，未打开新的桌面窗口');
      const args=['-AcceptClipboard=0','-SendClipboard=0','-SecurityTypes=VncAuth','-AutoSelect=0','-PreferredEncoding=Raw','-FullColor=1','-Shared=1',
        '-PointerEventInterval=0','-AlwaysCursor=1','-CursorType=System',`127.0.0.1::${connection.port}`];
      let child;
      try {
        // Apply only to this viewer: prevent Windows DPI bitmap enlargement of the Guest desktop.
        child=spawnImpl(viewerPath,args,{env:{...process.env,__COMPAT_LAYER:'HIGHDPIAWARE',VNC_PASSWORD:connection.password},shell:false,stdio:'ignore',detached:true,windowsHide:false});
        await new Promise((resolve,reject)=>{child.once('spawn',resolve);child.once('error',reject);});
      }catch {throw fail('VIEWER_START_FAILED','TigerVNC 未能打开；虚拟机继续运行，可点击“打开桌面”重试');}
      child.unref();
      return {viewer:'TigerVNC',viewerPid:child.pid,message:'桌面窗口已打开；关闭此窗口不会关闭虚拟机'};
    }
  };
}
