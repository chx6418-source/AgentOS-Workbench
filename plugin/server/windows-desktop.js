import crypto from 'node:crypto';
import {fail} from './util.js';
import {validateDesktopInput} from './guest-control.js';

export async function sendWindowsDesktopText(env,input,exec){
  validateDesktopInput(input);
  if(input.action!=='text'||env.managedOwner||env.windowsInstall?.state!=='ready'||env.sshUser!=='agentos-lab'||env.desktopState!=='ready')throw fail('DESKTOP_AGENT_REQUIRED','文本输入需要自动安装完成的普通账户桌面代理；旧虚拟机可继续使用按键操作');
  const nonce=crypto.randomUUID();
  const command=`$d=Join-Path $env:LOCALAPPDATA 'AgentOS\\DesktopInbox'; if(-not (Test-Path -LiteralPath $d)){throw 'Desktop session not ready'}; $request=Join-Path $d '${nonce}.request.json'; $response=Join-Path $d '${nonce}.response.json'; $stage=Join-Path $d '${nonce}.tmp'; try { [IO.File]::WriteAllBytes($stage,[Convert]::FromBase64String([Console]::In.ReadToEnd())); [IO.File]::Move($stage,$request); $until=[DateTime]::UtcNow.AddSeconds(20); while(-not (Test-Path -LiteralPath $response)){if([DateTime]::UtcNow -gt $until){throw 'Desktop response timed out; input must not be replayed automatically'}; Start-Sleep -Milliseconds 100}; [Console]::Write([IO.File]::ReadAllText($response)) } finally { foreach($p in @($stage,$request,$response)){if(Test-Path -LiteralPath $p){Remove-Item -LiteralPath $p -Force}} }`;
  const result=await exec(env,command,{timeoutMs:25000,input:Buffer.from(JSON.stringify({nonce,text:input.text}),'utf8').toString('base64')});
  let response;try{response=JSON.parse(result.stdout);}catch{ /* Invalid or incomplete acknowledgement is rejected below. */ }
  if(result.code!==0||response?.nonce!==nonce||response.sent!==true)throw fail('DESKTOP_INPUT_FAILED','桌面没有确认文本输入，可能尚未登录或已锁屏；不要自动重放，先截图核对');
  return {action:'text',sent:true};
}
