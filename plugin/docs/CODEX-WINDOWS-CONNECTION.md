# Codex 使用 Windows Guest

本次修复对象是独立 MCP + 现有 QEMU Windows，不替代 CetaMesh Core 托管权限。插件中心的工作台和 Codex 是两个入口：Codex 必须单独注册 MCP，并显式绑定实际包含 Windows 记录的 `AGENTOS_HOME`。

## 已修复的断点

- Codex 注册生成有效 TOML，不再使用 JSON 对象语法或把权限值 `1` 当路径；命令超时为900秒。
- Windows 的 attach 支持本地账户、私钥、可信主机密钥；真实 SSH 和 Windows 账户身份验证成功才写入 sshReady。
- Windows exec 显式使用编码后的 PowerShell，不依赖 SSH 默认 shell。文本文件操作支持中文与引号；二进制文件通过 SFTP 传输。
- 可将 MCP 限定到一台现有 VM；该模式不允许创建、删除、重新 attach 或改变连接。宿主文件只能通过专用交换目录传输，下载不覆盖已有结果。
- `agentos_desktop_open` 打开现有标准 Windows 的 TigerVNC。点击、截图、文字输入由客户端的 Computer Use 工具在查看器窗口中完成；MCP 本身不提供视觉模型。

## 一次性连接准备

先在宿主离线生成材料；这一步不启动 Guest、不改 VM 注册表：

```powershell
node scripts/prepare-windows-connection.mjs --id <Windows环境ID> --home <AGENTOS_HOME> --output <新的完整目录>
```

输出包括受限 ACL 的 SSH 私钥、固定主机公钥、`agentos-connection.iso`、`connection.json` 和 `exchange` 目录。材料包含该 Guest 的 SSH 主机私钥，保留在本机，不上传或放入公开插件 ZIP。脚本拒绝覆盖既有目录。

后续所有启动动作必须显式执行。准备完成时不要执行下一步，除非已留出足够内存并允许开机：

```powershell
node scripts/windows-connection-owner.mjs --connection <connection.json完整路径> --action status
node scripts/windows-connection-owner.mjs --connection <connection.json完整路径> --action start-setup --confirm-start
```

`start-setup` 只在这次启动挂载只读设置光盘，保留原安装 ISO 和磁盘记录。已经运行时拒绝重新启动。进入该 QEMU Windows 后，Owner 在 Guest 内管理员 PowerShell 执行光盘中的 `SETUP.PS1`。不带参数只显示计划；例如光盘为 D 盘时：

```powershell
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File D:\SETUP.PS1 -Apply
```

只对该次脚本进程指定 RemoteSigned，不改全局执行策略。设置会从 Windows 可选功能安装 OpenSSH Server（若缺失，需 Guest 联网），创建普通用户 `agentos-lab`，使用固定公钥认证并仅允许 QEMU 网关10.0.2.2访问Guest端口22。脚本拒绝在物理宿主执行，拒绝接管未知账户或已配置的SSH服务。Owner 在 Guest 本地选择该普通用户桌面密码；密码不会回传或写入连接材料。SSH 禁用口令认证。

完成后宿主执行一次真实连接验证：

```powershell
node scripts/windows-connection-owner.mjs --connection <connection.json完整路径> --action attach
```

该动作核对 SSH 主机公钥、Windows 用户/SID、系统类型和普通用户身份，并通过 QMP 弹出/确认设置光盘已移除后才登记。光盘被占用时拒绝交接，避免实验账户通过光盘读取安装时的私有材料。准备了密钥不等于连通成功。Scoped MCP 无权调用 attach，避免模型替换获授权 VM 的实际端点。

## Codex 注册与使用

```powershell
node install.mjs --target codex --home <AGENTOS_HOME> --env-id <Windows环境ID> --transfer-root <exchange完整路径> --allow-unmanaged-root
```

历史开关名 `allow-unmanaged-root` 表示允许独立客户端执行/写入；Windows 内实际权限仍由登录账户决定，本方案为普通用户。注册只管理自己的标记块，并在写前备份原配置。Codex 客户端须重新加载 MCP 配置；可用 `codex mcp get agentos --json` 核对注册。

支持的工作流：`agentos_env_start` → `agentos_exec` → `agentos_upload_file` / `agentos_download_file` → `agentos_desktop_open`。执行参数为 PowerShell，例如 `$env:COMPUTERNAME; whoami`。二进制传输的 `hostPath` 必须在 exchange 内，`guestPath` 为 `C:\...` 完整路径；源和目标目录须已存在。文件路径含控制字符、通配符或双引号时拒绝。用文件SHA256交叉核验大验收包及回传结果。

图形验收应由 Owner 先在 TigerVNC 中登录 `agentos-lab`，使桌面与 SSH 使用同一普通用户。Codex 不代输密码或操作 UAC；登录之后可操作应用界面。远程 SSH 启动的 GUI 进程不保证出现在当前交互桌面，GUI 验收从实际桌面启动程序。

## 验收边界

当前准备阶段验证了宿主源码、真实 Codex 配置解析、真实 PowerShell 临时文件往返、脚本解析/只读计划以及离线设置光盘。实际 Guest OpenSSH 安装、认证、SFTP、大文件校验和 TigerVNC 本轮操作均待开机完成。

这台既有 Windows 使用 NAT 联网；该配置不等于已验收的恶意软件隔离环境。后续先运行自建无害样例。ReverseLab 的完整产品安装/分析/卸载、普通用户 GUI 和各 Provider 验收仍分别取证，不能由连接探针替代。保留既有 Hyper-V 验收记录。
