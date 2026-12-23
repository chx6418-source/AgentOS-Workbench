import {fail} from './util.js';
import {isWindowsGuest} from './windows-guest.js';

// Common contract, independent of whether the client is Codex, Claude or CetaMesh.
// "configured" is a previous enrollment check, never a claim of live availability.
export function describeGuestControl(env){
  const mobile=env.backend==='android'||env.backend==='ios',windows=isWindowsGuest(env),linuxDesktop=env.linuxDesktop==='xfce'&&env.desktopState==='ready';
  const control={commandExecution:env.backend!=='ios',files:env.backend!=='ios',lifecycle:true,desktopScreenshot:mobile||env.runtime==='wsl-standard'||linuxDesktop,desktopInput:env.backend==='android'||env.runtime==='wsl-standard'||linuxDesktop,elevatedExecution:env.backend==='ios'?'unsupported':env.backend==='android'?'image-dependent':windows?(env.guestAdmin?.verified?'configured':'not-configured'):(['wsl','docker'].includes(env.backend)||env.kind==='cloud')?'root':'account-dependent',defaultUser:windows?env.sshUser||'not-connected':mobile?'shell':env.sshUser||'root',hostControl:false,limitations:[]};
  if(env.backend==='ios')control.limitations.push('官方 iOS Simulator 仅提供已实现的生命周期、应用安装和截图；不提供任意系统命令、内核 root 或 Mac 宿主控制。');
  if(env.backend==='android')control.limitations.push('root 需镜像支持 adb root；生产版/Google Play 镜像可能拒绝。');
  if(!control.desktopInput)control.limitations.push('当前后端没有可用图形输入通道。');
  control.privilegeInterface={request:{privileged:true},tools:['agentos_exec','agentos_read_file','agentos_write_file','agentos_list_files',...windows?['agentos_upload_file','agentos_download_file']:[]],level:windows?'administrator':env.backend==='ios'?'unsupported':'root',identityVerifiedPerCall:true,clientIndependent:true};
  if(env.managedOwner)control.limitations.push('此环境仍须遵守 CetaMesh Core 的授权合同。');
  return control;
}
export async function elevatedGuest(env,backend){
  if(env.managedOwner)throw fail('MANAGED_CONTROL_REQUIRED','托管 Guest 的提权必须由 Core 授权，不能从独立 MCP 扩权');
  if(isWindowsGuest(env)){
    if(env.guestAdmin?.verified!==true||env.guestAdmin.user!=='agentos-recovery'||!env.guestAdmin.sid)throw fail('ADMIN_NOT_CONFIGURED','这台 Windows 尚未配置管理员控制通道；新建自动安装系统会自动完成');
    const patch=await backend.attach(env,{guestOs:'windows',sshUser:env.guestAdmin.user,sshPort:env.sshPort,keyFile:env.keyFile,knownHostsFile:env.knownHostsFile});
    if(patch.sshIdentity?.administrator!==true||patch.sshIdentity.sid!==env.guestAdmin.sid)throw fail('ADMIN_IDENTITY_MISMATCH','管理员通道实际权限或身份已改变，未执行提权操作');
    return {...env,...patch};
  }
  if(env.backend==='ios')throw fail('UNSUPPORTED_PRIVILEGE','官方 iOS Simulator 不支持该管理员控制通道');
  if(env.backend==='android'){
    if(!backend.enableRoot)throw fail('UNSUPPORTED_PRIVILEGE','当前 Android 后端未提供 root');
    await backend.enableRoot(env);return env;
  }
  const r=await backend.exec(env,'id -u',{timeoutMs:10000});
  if(r.code!==0||r.stdout.trim()!=='0')throw fail('ADMIN_NOT_CONFIGURED','当前 Linux 连接尚未取得 root 权限');
  return env;
}
export function validateDesktopInput(input){
  if(!input||typeof input!=='object'||Object.keys(input).some(k=>!['action','x','y','button','key','text','delta'].includes(k))||!['move','click','key','text','scroll'].includes(input.action))throw fail('INVALID_DESKTOP_INPUT','桌面输入参数无效');
  if(['move','click'].includes(input.action)&&(!Number.isInteger(input.x)||!Number.isInteger(input.y)||input.x<0||input.y<0||input.x>8191||input.y>8191))throw fail('INVALID_DESKTOP_INPUT','鼠标坐标必须为有效屏幕像素');
  if(input.action==='click'&&!['left','middle','right'].includes(input.button||'left'))throw fail('INVALID_DESKTOP_INPUT','鼠标按键无效');
  if(input.action==='key'&&(typeof input.key!=='string'||!/^[a-z0-9_]+(?:\+[a-z0-9_]+){0,3}$/.test(input.key)||input.key.length>60))throw fail('INVALID_DESKTOP_INPUT','按键必须是明确的键名组合');
  if(input.action==='text'&&(typeof input.text!=='string'||!input.text||input.text.length>8192||input.text.includes('\0')))throw fail('INVALID_DESKTOP_INPUT','文本必须为 1–8192 字符');
  if(input.action==='scroll'&&(!Number.isInteger(input.delta)||Math.abs(input.delta)>20||input.delta===0))throw fail('INVALID_DESKTOP_INPUT','滚动次数须为 -20 至 20 的非零整数');
  return input;
}
