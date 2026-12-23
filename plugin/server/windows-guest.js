// Windows Guest commands are explicitly PowerShell; the SSH server's default shell
// may be cmd.exe. Only the encoded script crosses that shell boundary.
import {fail} from './util.js';

export function isWindowsGuest(env) {
  return env.guestOs === 'windows' || (env.guestOs == null && /^qemu-windows-/.test(env.image || ''));
}

export function powershellLiteral(value) {
  if (typeof value !== 'string' || value.includes('\0')) throw fail('INVALID_PATH','Windows Guest 路径无效');
  return "'" + value.replaceAll("'","''") + "'";
}

export function windowsCommand(command) {
  const script = `$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; $OutputEncoding=[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); $global:LASTEXITCODE=0; try { & {\n${command}\n}; if (-not $?) { exit 1 }; exit $global:LASTEXITCODE } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }`;
  return `powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(script,'utf16le').toString('base64')}`;
}

export const WINDOWS_IDENTITY_COMMAND = `$id=[Security.Principal.WindowsIdentity]::GetCurrent(); $p=[Security.Principal.WindowsPrincipal]::new($id); [ordered]@{protocol='agentos-windows-ssh-v1'; os=[Environment]::OSVersion.Platform.ToString(); computer=$env:COMPUTERNAME; user=$env:USERNAME; sid=$id.User.Value; administrator=$p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)} | ConvertTo-Json -Compress`;

export function parseWindowsIdentity(stdout, user) {
  let identity;
  try { identity=JSON.parse(String(stdout).replace(/^\uFEFF/,'').trim()); } catch { /* rejected below */ }
  if (identity?.protocol!=='agentos-windows-ssh-v1' || identity.os!=='Win32NT' ||
      String(identity.user).toLowerCase()!==user.toLowerCase() || !/^S-1-5-/.test(identity.sid || '') ||
      typeof identity.administrator!=='boolean' || !identity.computer) {
    throw fail('SSH_IDENTITY_MISMATCH','SSH 未返回与指定账户一致的 Windows 身份；未登记连接');
  }
  return identity;
}

// Owner-only enrollment, not a scoped MCP operation. Do not hand the connection
// to lab automation until QMP confirms that private setup media is absent.
export async function finishWindowsAttach({registry,backend,env,connection}) {
  const patch=await backend.attach(env,{guestOs:'windows',sshUser:connection.sshUser,sshPort:env.sshPort,keyFile:connection.keyFile,knownHostsFile:connection.knownHostsFile});
  if(patch.sshIdentity?.administrator!==false)throw fail('SSH_IDENTITY_MISMATCH','实验连接必须使用普通 Windows 用户，未更新注册表');
  const media=await backend.ejectInstallationMedia({...env,isoFile:connection.setupIso});
  if(media.installationMediaAttached!==false)throw fail('SETUP_MEDIA_ATTACHED','设置光盘尚未确认弹出，未授予实验连接');
  await registry.update(env.id,{...patch,setupMediaMounted:false});
  return {id:env.id,connected:true,setupMediaEjected:true,identity:patch.sshIdentity};
}
