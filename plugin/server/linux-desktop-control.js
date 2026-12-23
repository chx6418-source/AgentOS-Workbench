import {fail,quoteGuestPath} from './util.js';

const MAX_SCREENSHOT_BYTES=3*1024*1024;
const PNG_SIGNATURE=Buffer.from([137,80,78,71,13,10,26,10]);
const PNG_END=Buffer.from([0,0,0,0,73,69,78,68,174,66,96,130]);
const IMAGES=new Set(['qemu-debian-12','qemu-ubuntu-24.04']);
const FIELDS={move:['action','x','y'],click:['action','x','y','button'],key:['action','key'],text:['action','text'],scroll:['action','x','y','delta']};
const BUTTONS={left:1,middle:2,right:3};
const MODIFIERS={ctrl:'ctrl',ctrl_r:'Control_R',alt:'alt',alt_r:'Alt_R',shift:'shift',shift_r:'Shift_R',meta_l:'super',meta_r:'Super_R'};
const KEYS={ret:'Return',tab:'Tab',esc:'Escape',spc:'space',backspace:'BackSpace',caps_lock:'Caps_Lock',num_lock:'Num_Lock',scroll_lock:'Scroll_Lock',pause:'Pause',print:'Print',sysrq:'Sys_Req',home:'Home',end:'End',pgup:'Prior',pgdn:'Next',insert:'Insert',delete:'Delete',up:'Up',down:'Down',left:'Left',right:'Right',minus:'minus',equal:'equal',comma:'comma',dot:'period',slash:'slash',backslash:'backslash',semicolon:'semicolon',apostrophe:'apostrophe',grave_accent:'grave',bracket_left:'bracketleft',bracket_right:'bracketright',less:'less',ctrl:'Control_L',ctrl_r:'Control_R',alt:'Alt_L',alt_r:'Alt_R',shift:'Shift_L',shift_r:'Shift_R',meta_l:'Super_L',meta_r:'Super_R',kp_add:'KP_Add',kp_subtract:'KP_Subtract',kp_multiply:'KP_Multiply',kp_divide:'KP_Divide',kp_decimal:'KP_Decimal',kp_enter:'KP_Enter'};

function target(env){
  if(!env||env.managedOwner)throw fail('DESKTOP_UNSUPPORTED','托管 Guest 桌面必须使用 Core 授权通道');
  if(env.backend!=='qemu'||env.kind!=='cloud'||!IMAGES.has(env.image)||typeof env.id!=='string'||!/^[a-z0-9][a-z0-9._-]{1,63}$/.test(env.id))throw fail('DESKTOP_UNSUPPORTED','桌面控制仅支持独立 Owner 的 Debian 12 / Ubuntu 24.04 QEMU 云镜像');
  if(env.linuxDesktop!=='xfce'||env.desktopState!=='ready')throw fail('DESKTOP_NOT_READY','请先完成 Linux Xfce 桌面准备');
}

function invalid(message='桌面输入参数无效'){throw fail('INVALID_DESKTOP_INPUT',message);}
function pixel(value){return Number.isInteger(value)&&value>=0&&value<=8191;}
function keySequence(key){
  if(typeof key!=='string'||key.length>60||!/^[a-z0-9_]+(?:\+[a-z0-9_]+){0,3}$/.test(key))invalid('按键必须是明确的小写键名组合');
  const parts=key.split('+'),last=parts.pop(),groups=new Set();
  const modifiers=parts.map(part=>{
    const mapped=Object.hasOwn(MODIFIERS,part)?MODIFIERS[part]:null,group=part.replace(/_[lr]$/,'');
    if(!mapped||groups.has(group))invalid('按键组合包含无效或重复的修饰键');
    groups.add(group);return mapped;
  });
  const symbol=Object.hasOwn(KEYS,last)?KEYS[last]:(/^[a-z0-9]$/.test(last)?last:/^f(?:[1-9]|1[0-9]|2[0-4])$/.test(last)?last.toUpperCase():/^kp_[0-9]$/.test(last)?last.toUpperCase():null);
  if(!symbol||parts.length&&Object.hasOwn(MODIFIERS,last))invalid('不支持该按键；请使用 ret、esc、spc、ctrl+c 等键名');
  return [...modifiers,symbol].join('+');
}

function normalizedInput(input){
  if(!input||typeof input!=='object'||Array.isArray(input)||typeof input.action!=='string'||!Object.hasOwn(FIELDS,input.action))invalid();
  if(Object.keys(input).some(key=>!FIELDS[input.action].includes(key)))invalid();
  const {action}=input;
  if(action==='move'||action==='click'){
    if(!pixel(input.x)||!pixel(input.y))invalid('鼠标坐标必须为 0–8191 的整数像素');
    const normalized={action,x:input.x,y:input.y};
    if(action==='click'){
      const button=input.button===undefined?'left':input.button;
      if(typeof button!=='string'||!Object.hasOwn(BUTTONS,button))invalid('鼠标按键必须为 left、middle 或 right');
      normalized.button=button;
    }
    return {normalized};
  }
  if(action==='key')return {normalized:{action,key:input.key},key:keySequence(input.key)};
  if(action==='text'){
    if(typeof input.text!=='string'||!input.text||input.text.length>8192||Buffer.byteLength(input.text)>16384||/[\x00-\x08\x0b-\x1f\x7f]/.test(input.text))invalid('文本须为 1–8192 字符、最多 16 KiB UTF-8，且不含控制字符（换行和制表符除外）');
    return {normalized:{action,bytes:Buffer.byteLength(input.text)},text:input.text};
  }
  if(!Number.isInteger(input.delta)||input.delta===0||Math.abs(input.delta)>20)invalid('滚动次数须为 -20 至 20 的非零整数');
  const normalized={action,delta:input.delta};
  if(input.x!==undefined||input.y!==undefined){
    if(!pixel(input.x)||!pixel(input.y))invalid('滚动位置必须同时提供有效 x、y 像素');
    normalized.x=input.x;normalized.y=input.y;
  }
  return {normalized};
}

const argv=values=>values.map(value=>quoteGuestPath(String(value))).join(' ');

// Only this fixed display and ordinary Guest user receive graphical input.
// The root SSH connection checks the installation marker, then drops identity.
function command(env,script){
  return `test "$(/bin/cat /var/lib/agentos-desktop/owner 2>/dev/null)" = ${quoteGuestPath(env.id)} || exit 73\nexec ${argv(['/usr/sbin/runuser','-u','agentos-desktop','--','/usr/bin/env','DISPLAY=:1','XAUTHORITY=/home/agentos-desktop/.Xauthority','HOME=/home/agentos-desktop','PATH=/usr/bin:/bin','LC_ALL=C.UTF-8','/bin/sh','-c',script])}`;
}

function preflight(tool){
  return `set -eu\ntest -x ${quoteGuestPath(`/usr/bin/${tool}`)} || exit 71\ntest -r "$XAUTHORITY" || exit 72\n`;
}

function pointer(input){
  if(input.x===undefined)return '';
  return `geometry="$(/usr/bin/xdotool getdisplaygeometry)" || exit 72
set -- $geometry
test "$#" -eq 2 || exit 72
case "$1:$2" in *[!0-9:]*|:*|*:) exit 72;; esac
test ${input.x} -lt "$1" && test ${input.y} -lt "$2" || exit 75
${argv(['/usr/bin/xdotool','mousemove','--sync',input.x,input.y])}
`;
}

function inputScript(input){
  const {normalized:n}=input;
  let script=preflight('xdotool')+pointer(n),args;
  if(n.action==='move')return script;
  if(n.action==='click')args=['click','--clearmodifiers',BUTTONS[n.button]];
  if(n.action==='key')args=['key','--clearmodifiers',input.key];
  if(n.action==='text')args=['type','--clearmodifiers','--delay','1','--file','-'];
  // X11 buttons 4/5 are wheel up/down. Positive delta is up across backends.
  if(n.action==='scroll')args=['click','--clearmodifiers','--repeat',Math.abs(n.delta),'--delay','40',n.delta>0?4:5];
  return script+`exec ${argv(['/usr/bin/xdotool',...args])}\n`;
}

function screenshotScript(){
  return preflight('scrot')+`umask 077
capture_dir="$(/usr/bin/mktemp -d /tmp/agentos-desktop-capture.XXXXXXXXXX)"
trap '/bin/rm -f -- "$capture_dir/screen.png"; /bin/rmdir -- "$capture_dir"' 0
trap 'exit 129' 1
trap 'exit 130' 2
trap 'exit 143' 15
/usr/bin/scrot --pointer "$capture_dir/screen.png"
bytes="$(/usr/bin/wc -c < "$capture_dir/screen.png")"
test "$bytes" -le ${MAX_SCREENSHOT_BYTES} || exit 74
printf 'AGENTOS_DESKTOP_PNG\\n'
/usr/bin/base64 -w 0 "$capture_dir/screen.png"
printf '\\n'
`;
}

function checkedResult(result){
  if(result?.code===0)return result;
  const errors={
    71:['DESKTOP_CONTROL_TOOLS_MISSING','Guest 缺少 scrot 或 xdotool；旧版桌面请重新运行“准备 Linux 桌面”安装这些依赖后重试'],
    72:['DESKTOP_NOT_READY','Xfce 显示 :1 或用户 Xauthority 尚未就绪，请先打开并检查桌面'],
    73:['DESKTOP_OWNER_MISMATCH','Guest 桌面安装标记与当前环境不一致，未执行桌面控制'],
    74:['DESKTOP_SCREENSHOT_TOO_LARGE','桌面 PNG 超过 3 MiB，请降低 Guest 桌面分辨率后重试'],
    75:['DESKTOP_COORDINATES_OUT_OF_RANGE','鼠标坐标超出当前 Guest 桌面尺寸，请重新截图后使用图中像素坐标']
  };
  throw fail(...(errors[result?.code]||['LINUX_DESKTOP_CONTROL_FAILED','Linux 桌面操作未完成；请检查 Guest Xfce 会话和 SSH 连接后重试']));
}

function screenshotResult(stdout){
  if(typeof stdout!=='string')throw fail('INVALID_DESKTOP_SCREENSHOT','Guest 未返回有效 PNG 截图');
  if(stdout.length>4*Math.ceil(MAX_SCREENSHOT_BYTES/3)+64)throw fail('DESKTOP_SCREENSHOT_TOO_LARGE','桌面 PNG 超过 3 MiB');
  const match=/^AGENTOS_DESKTOP_PNG\r?\n([A-Za-z0-9+/]+={0,2})\r?\n?$/.exec(stdout);
  if(!match)throw fail('INVALID_DESKTOP_SCREENSHOT','Guest 未返回有效 PNG 截图');
  const data=match[1],png=Buffer.from(data,'base64');
  if(png.length>MAX_SCREENSHOT_BYTES)throw fail('DESKTOP_SCREENSHOT_TOO_LARGE','桌面 PNG 超过 3 MiB');
  if(data!==png.toString('base64')||png.length<45||!png.subarray(0,8).equals(PNG_SIGNATURE)||png.readUInt32BE(8)!==13||png.toString('ascii',12,16)!=='IHDR'||!png.subarray(-12).equals(PNG_END))throw fail('INVALID_DESKTOP_SCREENSHOT','Guest 截图不是完整的 PNG 文件');
  const width=png.readUInt32BE(16),height=png.readUInt32BE(20);
  if(width<1||height<1||width>8192||height>8192)throw fail('INVALID_DESKTOP_SCREENSHOT','Guest PNG 桌面尺寸无效或超出 8192 像素');
  return {mimeType:'image/png',data,bytes:png.length,width,height};
}

export function createLinuxDesktopControl({exec}){
  if(typeof exec!=='function')throw new TypeError('Linux desktop control requires Guest exec');
  return {
    async screenshot(env){
      target(env);
      const result=checkedResult(await exec(env,command(env,screenshotScript()),{timeoutMs:30000,input:null,maxOutputBytes:8*1024*1024}));
      return screenshotResult(result.stdout);
    },
    async input(env,input){
      target(env);
      const parsed=normalizedInput(input);
      checkedResult(await exec(env,command(env,inputScript(parsed)),{timeoutMs:30000,input:parsed.text??null,maxOutputBytes:8192}));
      return parsed.normalized;
    }
  };
}
