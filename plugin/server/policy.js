// 独立 MCP / CLI / UI 均属于 unmanaged 边界；不接收 CetaMesh Core 的授权。
// 高权限操作仅在使用者明确 opt-in 后启用，且 opt-in 不授予任何 managed 能力。
import { fail } from './util.js';

const READ_ONLY = new Set([
  'agentos_status', 'agentos_backend_list', 'agentos_env_list',
  'agentos_read_file', 'agentos_list_files', 'agentos_env_logs'
  , 'agentos_control_status', 'agentos_runtime_status', 'agentos_network_status', 'agentos_capture_list'
]);
const SCOPED_OPERATIONS = new Set([...READ_ONLY,'agentos_exec','agentos_write_file','agentos_upload_file','agentos_download_file','agentos_desktop_open','agentos_desktop_screenshot','agentos_desktop_input','agentos_app_install','agentos_device_screenshot','agentos_env_start','agentos_env_stop','agentos_network_set','agentos_capture_start','agentos_capture_stop','agentos_capture_export','agentos_capture_delete','agentos_capture_delete_many']);

export function isReadOnlyTool(name,args={}){
  return (READ_ONLY.has(name)&&args?.privileged!==true)||(name==='agentos_snapshot'&&args?.action==='list');
}

export function createUnmanagedPolicy({ allowRoot = false, allowedEnvIds = null } = {}) {
  const scope = allowedEnvIds == null ? null : new Set(allowedEnvIds);
  if (scope && (!scope.size || [...scope].some(id=>!(/^[a-z0-9][a-z0-9._-]{1,63}$/).test(id)))) throw fail('INVALID_ENV_SCOPE','Guest 授权范围无效');
  return Object.freeze({
    mode: 'unmanaged',
    allowRoot: allowRoot === true,
    allowsEnv: id => scope == null || scope.has(id),
    check(name, args = {}) {
      if (scope && (!SCOPED_OPERATIONS.has(name) || (!['agentos_status','agentos_backend_list','agentos_env_list'].includes(name) && !scope.has(args.id))))
        throw fail('ENV_OUT_OF_SCOPE','此 MCP 连接仅允许操作所有者指定的虚拟机');
      if (isReadOnlyTool(name,args)) return;
      if (allowRoot === true) return;
      throw fail('UNMANAGED_ROOT_DISABLED',
        '独立 MCP/CLI/控制台的高权限操作默认关闭；请由所有者显式配置 AGENTOS_UNMANAGED_ALLOW_ROOT=1 或安装器 --allow-unmanaged-root。');
    }
  });
}
