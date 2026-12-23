// Owner-local Linux desktop. Guest VNC is reachable only through loopback SSH forwarding.
import crypto from 'node:crypto';
import {spawn} from 'node:child_process';
import {fail,findFreePort,which} from './util.js';
import {worker} from './setup.js';
import {createDesktopViewer} from './desktop-viewer.js';

const IMAGES=new Set(['qemu-debian-12','qemu-ubuntu-24.04']);
const SECRET='/var/lib/agentos-desktop/connection';
export function supportedLinuxDesktop(env){return env?.backend==='qemu'&&env.kind==='cloud'&&IMAGES.has(env.image);}
export function localInstallProxy(value){
  try{const u=new URL(value);return u.protocol==='http:'&&['127.0.0.1','localhost'].includes(u.hostname)&&!u.username&&!u.password&&u.pathname==='/'&&!u.search&&!u.hash?`127.0.0.1:${u.port||80}`:null;}catch{return null;}
}

function installScript(env,password,proxyPort){
  const browser=env.image==='qemu-debian-12'?'firefox-esr':'epiphany-browser';
  return `set -eu
umask 077
marker=/var/lib/agentos-desktop/owner
if test -f "$marker"; then
  test "$(cat "$marker")" = '${env.id}' || exit 42
else
  if id agentos-desktop >/dev/null 2>&1 || test -e /etc/systemd/system/agentos-desktop.service || test -e /usr/local/lib/agentos-desktop-session; then exit 43; fi
fi
export DEBIAN_FRONTEND=noninteractive
${proxyPort?`export http_proxy=http://127.0.0.1:${proxyPort} https_proxy=http://127.0.0.1:${proxyPort}`:''}
apt-get -o Acquire::Retries=3 -o Acquire::http::Timeout=30 -o Acquire::ForceIPv4=true -o Acquire::Languages=none -o Acquire::IndexTargets::deb-src::Sources::DefaultEnabled=false update >> /var/log/agentos-desktop-install.log 2>&1
apt-get -o Acquire::Retries=3 -o Acquire::http::Timeout=30 -o Acquire::ForceIPv4=true install -y --no-install-recommends xfce4 xfce4-terminal dbus-x11 tigervnc-standalone-server tigervnc-tools ${browser} fonts-noto-cjk x11-utils scrot xdotool >> /var/log/agentos-desktop-install.log 2>&1
if ! id agentos-desktop >/dev/null 2>&1; then useradd --create-home --shell /bin/bash agentos-desktop; fi
install -d -m 700 /var/lib/agentos-desktop
printf '%s' '${env.id}' > "$marker"
install -d -o agentos-desktop -g agentos-desktop -m 700 /home/agentos-desktop/.vnc
if ! test -f '${SECRET}'; then printf '%s' '${password}' > '${SECRET}'; fi
test "$(wc -c < '${SECRET}')" -eq 8
cat '${SECRET}' | tigervncpasswd -f > /home/agentos-desktop/.vnc/passwd
chown agentos-desktop:agentos-desktop /home/agentos-desktop/.vnc/passwd
chmod 600 '${SECRET}' /home/agentos-desktop/.vnc/passwd
cat > /usr/local/lib/agentos-desktop-session <<'SESSION'
#!/bin/sh
unset SESSION_MANAGER DBUS_SESSION_BUS_ADDRESS
exec dbus-run-session -- startxfce4
SESSION
chmod 755 /usr/local/lib/agentos-desktop-session
cat > /etc/systemd/system/agentos-desktop.service <<'UNIT'
[Unit]
Description=AgentOS Xfce desktop (localhost only)
After=network.target
[Service]
Type=simple
User=agentos-desktop
Group=agentos-desktop
WorkingDirectory=/home/agentos-desktop
Environment=HOME=/home/agentos-desktop
Environment=XDG_RUNTIME_DIR=/run/agentos-desktop
RuntimeDirectory=agentos-desktop
RuntimeDirectoryMode=0700
ExecStart=/usr/bin/tigervncserver :1 -fg -localhost yes -geometry 1920x1080 -depth 24 -SecurityTypes VncAuth -PasswordFile /home/agentos-desktop/.vnc/passwd -xstartup /usr/local/lib/agentos-desktop-session
Restart=on-failure
RestartSec=3
[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --now agentos-desktop.service
for attempt in $(seq 1 40); do
  if systemctl is-active --quiet agentos-desktop.service && runuser -u agentos-desktop -- env DISPLAY=:1 XAUTHORITY=/home/agentos-desktop/.Xauthority xdpyinfo >/dev/null 2>&1; then
    printf 'AGENTOS_DESKTOP_READY\\n'; exit 0
  fi
  sleep 1
done
exit 44
`;
}

export function createLinuxDesktopService({registry,backend,canManage,viewer=createDesktopViewer(),spawnImpl=spawn,whichImpl=which,findPortImpl=findFreePort,waitImpl=async()=>{},proxyUrl=process.env.HTTPS_PROXY||process.env.HTTP_PROXY||process.env.https_proxy||process.env.http_proxy}){
  const jobs=worker(),tunnels=new Map();let preparing=false;
  function allowed(){if(!canManage())throw fail('UNMANAGED_ROOT_DISABLED','本次控制台管理权限已关闭');}
  function target(input){
    allowed();
    if(!input||Object.keys(input).some(k=>!['id','confirm'].includes(k))||typeof input.id!=='string'||!/^[a-z0-9][a-z0-9._-]{1,63}$/.test(input.id))throw fail('INVALID_REQUEST','Linux 桌面参数无效');
    const env=registry.get(input.id);
    if(!supportedLinuxDesktop(env)||env.managedOwner)throw fail('DESKTOP_UNSUPPORTED','桌面安装仅支持独立 Owner 的 Debian 12 / Ubuntu 24.04 QEMU 云镜像');
    return env;
  }
  async function checked(env,command,options){allowed();const r=await backend.exec(env,command,options);if(r.code!==0)throw fail('LINUX_DESKTOP_FAILED','Linux 桌面操作未完成；请检查 Guest 网络、磁盘空间及 apt/systemd 日志后重试');return r.stdout;}
  async function proxyForward(env){
    const endpoint=localInstallProxy(proxyUrl);if(!endpoint)return null;
    allowed();
    const args=['-N','-T','-i',env.keyFile,'-p',String(env.sshPort),'-o','BatchMode=yes','-o','StrictHostKeyChecking=no','-o',`UserKnownHostsFile=${process.platform==='win32'?'NUL':'/dev/null'}`,'-o','ExitOnForwardFailure=yes','-o','ServerAliveInterval=15','-o','ServerAliveCountMax=3','-R',`127.0.0.1:0:${endpoint}`,'root@127.0.0.1'];
    const child=spawnImpl(whichImpl('ssh')||'ssh',args,{shell:false,windowsHide:true,stdio:['ignore','ignore','pipe']});
    try{
      const port=await new Promise((resolve,reject)=>{
        let buffer='';const timer=setTimeout(()=>reject(Error('timeout')),10000);
        const done=(error,value)=>{clearTimeout(timer);error?reject(error):resolve(value);};
        child.once('error',()=>done(Error('spawn')));child.once('exit',()=>done(Error('closed')));
        child.stderr.on('data',data=>{buffer=(buffer+data.toString()).slice(-4096);const match=buffer.match(/Allocated port (\d+) for remote forward/);if(match)done(null,Number(match[1]));});
      });
      return {port,child};
    }catch{child.kill();throw fail('DESKTOP_PROXY_FAILED','宿主已配置本地 HTTP 代理，但无法建立临时安装通道；请检查代理是否运行');}
  }
  const service={
    ...jobs,
    close(){for(const tunnel of tunnels.values())tunnel.child.kill();tunnels.clear();},
    async prepare(input,onProgress=()=>{}){
      let env=target(input);
      if(preparing)throw fail('JOB_BUSY','Linux 桌面正在准备');
      preparing=true;let proxy;
      try{
        await registry.update(env.id,{desktopState:'installing'});
        onProgress('准备联网和 SSH；必要时正常重启这台 Linux');
        let running=await backend.isRunning(env);
        if(env.networkMode!=='nat'){
          if(running){allowed();await backend.stop(env);running=false;await registry.update(env.id,{status:'stopped'});}
          allowed();env=await registry.update(env.id,{networkMode:'nat'});
        }
        if(!running){allowed();const result=await backend.start(env,{waitMs:180000});env=await registry.update(env.id,{...result,status:'running',sshPort:env.sshPort});if(result.sshReady!==true)throw fail('GUEST_NOT_READY','Linux 已启动，SSH 尚未就绪，请稍后重试安装桌面');}
        const os=await checked(env,'. /etc/os-release; printf "%s\\n%s\\n" "$ID" "$VERSION_ID"',{timeoutMs:10000});
        const expected=env.image==='qemu-debian-12'?['debian','12']:['ubuntu','24.04'];
        if(os.trim()!==expected.join('\n'))throw fail('DESKTOP_UNSUPPORTED','Guest 实际发行版与所选桌面配置不匹配');
        onProgress('从发行版软件源安装 Xfce、浏览器、中文字体和桌面服务；可切换页面等待');
        proxy=await proxyForward(env);
        const output=await checked(env,'sh -s',{timeoutMs:1800000,input:installScript(env,crypto.randomBytes(6).toString('base64url'),proxy?.port)});
        if(!output.includes('AGENTOS_DESKTOP_READY'))throw fail('GUEST_NOT_READY','桌面服务未通过显示检查');
        allowed();await registry.update(env.id,{linuxDesktop:'xfce',desktopState:'ready'});
        return {id:env.id,desktop:'Xfce',resolution:'1920×1080',message:'Linux 图形桌面已就绪，可点击“打开桌面”'};
      }catch(error){await registry.update(env.id,{desktopState:'error'});throw error;}
      finally{proxy?.child.kill();preparing=false;}
    },
    start(input){
      target(input);if(input.confirm!==true)throw fail('APPROVAL_REQUIRED','请确认安装桌面、启用 NAT 及必要的正常重启');
      return jobs.begin('安装 Linux 图形桌面',[{title:'准备 Xfce 桌面',state:'queued'}],async(job,check)=>{
        check();job.environmentId=input.id;job.steps[0].state='running';
        const result=await service.prepare({id:input.id},message=>{job.steps[0].message=message;});
        check();job.steps[0].state='ready';job.progress=1;job.message=result.message;
      });
    },
    async open(input){
      const env=target(input);
      if(env.linuxDesktop!=='xfce'||env.desktopState!=='ready')throw fail('DESKTOP_NOT_READY','请先完成 Linux 桌面安装');
      if(!await backend.isRunning(env))throw fail('NOT_RUNNING','请先启动这台 Linux');
      if(!Number.isInteger(env.sshPort)||env.sshPort<1||env.sshPort>65535||typeof env.keyFile!=='string'||!env.keyFile)throw fail('INVALID_ENV','Linux SSH 连接信息无效');
      const password=(await checked(env,`systemctl start agentos-desktop.service && cat ${SECRET}`,{timeoutMs:20000})).trim();
      if(!/^[A-Za-z0-9_-]{8}$/.test(password))throw fail('DESKTOP_NOT_READY','桌面凭据无效，请重新准备桌面');
      allowed();
      let tunnel=tunnels.get(env.id);
      if(tunnel&&tunnel.sshPort!==env.sshPort){tunnel.child.kill();tunnels.delete(env.id);tunnel=null;}
      if(!tunnel){
        const ssh=whichImpl('ssh');if(!ssh)throw fail('TOOL_MISSING','缺少 OpenSSH 客户端');
        const port=await findPortImpl('127.0.0.1');allowed();
        const args=['-N','-T','-i',env.keyFile,'-p',String(env.sshPort),'-o','BatchMode=yes','-o','StrictHostKeyChecking=no','-o',`UserKnownHostsFile=${process.platform==='win32'?'NUL':'/dev/null'}`,'-o','ExitOnForwardFailure=yes','-o','ServerAliveInterval=15','-o','ServerAliveCountMax=3','-L',`127.0.0.1:${port}:127.0.0.1:5901`,'root@127.0.0.1'];
        const child=spawnImpl(ssh,args,{shell:false,windowsHide:true,detached:true,stdio:'ignore'});
        await new Promise((resolve,reject)=>{child.once('spawn',resolve);child.once('error',()=>reject(fail('DESKTOP_TUNNEL_FAILED','SSH 桌面通道无法启动')));});child.unref();
        tunnel={port,child,sshPort:env.sshPort};tunnels.set(env.id,tunnel);
        child.once('exit',()=>{if(tunnels.get(env.id)?.child===child)tunnels.delete(env.id);});
      }
      await waitImpl(tunnel.port);allowed();
      return viewer.open({port:tunnel.port,password},{authorize:()=>canManage()});
    }
  };
  return service;
}
