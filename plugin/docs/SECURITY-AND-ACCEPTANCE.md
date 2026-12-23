# AgentOS 2.0 安全边界、安装与验收

> 当前为 **候选源码包**。`agentos.system.json` 的 `proposal-requires-host-loader` 意味着 CetaMesh 桌面端尚需独立 System Host Loader/Broker 适配。此处的插件包不是 Extension v1 的安装包，也不是已完成 Windows 真机验收的正式发行版。

## 两种入口

| 模式 | 启动入口 | 数据域 | 授权来源 | 当前状态 |
| --- | --- | --- | --- | --- |
| 独立 MCP | `node server/index.mjs` | `AGENTOS_HOME`（默认 `~/.agentos`） | 所有者显式 opt-in | 已离线测试 |
| CetaMesh 托管 | `node server/managed/stdio.mjs` | Core 独立指定 `CETAMESH_AGENTOS_MANAGED_HOME` | Core 签名的逐操作授权 | Host 契约已离线测试；Core Loader 待集成 |

托管子进程必须由 Core 启动并传入每次启动新生成的高熵会话密钥（`CETAMESH_AGENTOS_SESSION_KEY`，不得记录到日志）；
Core 在发出请求前必须完成 Actor、Task、Workspace、Profile、审批及 Backend 配额检查，之后才签发带有
`namespace`、`scopeId`、`workspaceId`、`taskId`、`operationId`、`capability`、`contextRef`、
`environmentId`、`inputDigest`、`expiresAt`、`limits` 的短期 HMAC-SHA256 grant。
`inputDigest` 为 JSON 输入的 SHA-256，签名数据格式为 `base64url(JSON(claims)).base64url(HMAC)`。
模型不得自己填写 Actor/Approval；未绑定的环境 ID、过期/修改过的操作必须拒绝。
`agentos.env.delete` 和 `agentos.snapshot.restore` 要求另外的 `destructiveApproved=true` 授权。

取消和重复调用：Host 记录曾开始执行的 operationId；不确定结果置 `NEEDS_RECONCILIATION`。
重启后相同 operationId 不可自动重放。Host 崩溃或超时后 Core 必须读取资源真实状态并决定后续新操作。
只读操作不在此 journal 中持久化；Core 需自行记录审计事件。

## 独立 MCP 升级/回滚

1. 完整备份现有 `AGENTOS_HOME` 与各 MCP 客户端配置；不要删除旧环境、镜像或快照。
2. 验证 `node test/run.mjs`，审查 `CHANGELOG.md` 的高权限默认值改变。
3. 默认安装（只读）：`node install.mjs --target dsh|claude|codex|generic`（一次只选一个目标）。
4. 若**所有者**确定要允许该外部 Agent 在隔离 Guest 中执行 root，再为所选目标运行 `node install.mjs --target codex --allow-unmanaged-root` 等相应命令，然后重启客户端。
5. 回滚 MCP 注册：`node install.mjs --target codex --uninstall`；保留所有环境数据。安装器每次修改用户配置前生成备份；需要恢复旧配置时可手工比对备份文件。

托管模式由 Core System Host Loader 单独处理安装、卸载及数据迁移；**不要**通过普通 Extension 的 `shell/native/process/download` 权限绕过安全门禁。未核实签名、版本、路径及 Core 授权前，不要启用托管进程。

## 安全限制与真实验收状态

白黑主题和自定义安装位置的后续验收见 [主题与存储记录](THEMES-AND-STORAGE-2026-11-07.md)。新宿主路径选项仅用于独立 Owner 模式，受管 Core 合同继续拒绝这些字段。

- Docker：容器标签与 Registry ID 双重归属、无宿主挂载、默认断网、去 capabilities、禁提权及默认 2 GiB 内存上限；容器并非 VM 安全边界。
- QEMU：hostfwd 只绑 127.0.0.1；`restrict=on` 禁 Guest 通过宿主出站，但保留显式 SSH 端口映射；Guest 仍可能有镜像漏洞，镜像来源需验证。
- WSL：旧版用户发行版拒绝危险操作；不保证恶意代码隔离。受管创建 WSL 暂时不支持，不能将已安装的 Ubuntu 擅自转为 AgentOS 资产。
- Guest 命令输出被截断/关键字段脱敏，但任意命令仍可能主动输出秘密或攻击 Guest；必须由 Core 限定可信 Task 的访问范围。
- 2026-11-07 原生工作台已从当前源码重新构建，进度条崩溃修复已含在当前 EXE 中。后续真实环境检查见 [实机验收](REAL-ENVIRONMENT-2026-11-07.md)。
- 本机独立模式 Docker/QEMU Ubuntu 创建、启动、root 执行、文件读写、正常停止与重启持久化通过；独立 WSL Ubuntu 安装和重启通过，未转为插件资产。
- Windows 纯净环境、真实快照/恢复/删除、Windows Guest、CetaMesh Core/Agent 端到端调用、插件中心真实安装、Defender 与签名仍为 **NOT_RUN**；不得将本次 Linux 验证扩展到这些范围。
- 包哈希用于完整性比对，并不等于可信软件签名。若公开发布需审核 GPL-3.0 及所有第三方许可，并加入许可证全文/NOTICE。

## 最低验收清单

2026-11-07 候选修订的代码及离线验收见 [实施记录](IMPLEMENTATION-2026-11-07.md)。本轮由 Owner 明确跳过 Core 集成。

1. 核对包 SHA-256、来源、二进制许可，确认 manifest 仍为提案状态，且未包含 `extension.json` 越权声明。
2. 独立 MCP 默认拒绝 root 与删除，显式开关才可用；跨客户端数据目录不可与受管根重叠。
3. Core 授权/过期/跨 Scope/输入摘要不匹配/无归属/重复 operationId 均被拒绝，真实后端无动作。
4. 受管 Linux Docker/QEMU 在受控 Windows 环境内完成创建、执行、文件、快照、停止、删除全链；确认默认 Guest 断网；核查剩余资源。
5. 通过原有 `environment.test` 回归与全部 Broker/Extension/插件中心测试，确认未绕过 Extension v1 禁止权限。
6. 独立验证安装、卸载、升级、关闭后数据保留、崩溃恢复、日志脱敏与资源清理，并记录 Owner 审批证据。
# 2026-11-07 标准主机补充

Windows 11 标准主机的默认网络仍为隔离。独立 Owner 可在本地管理界面为指定 VM 显式启用 NAT；启用后允许 Guest 主动访问外网与其可达网络，不再声称网络隔离。该配置不进入受管 Core 能力与参数，不为其它 VM 自动打开。iOS 接入只提供专属 Simulator 操作，不提供 Mac 通用 shell；私钥文件内容不进入配置、日志或 ZIP。最新实际验收范围见 `STANDARD-AND-MOBILE-2026-11-07.md`。

