# AgentOS 2.0 —— 沙箱电脑（独立 MCP / CetaMesh System Host 适配开发中）

> **源码仓库说明**：本目录是 AgentOS 2.0 插件源码快照。发布用 `AgentOSConsole.exe` 与 `vendor/` 下的第三方二进制组件不随本仓库分发，只保留 `vendor/` 中的 README 和许可证声明。Windows 客户机自动安装、桌面查看器和完整打包自测需要按 `vendor/*/README.md` 获取并核对对应固定版本组件；仅检出源码时，缺少这些组件的测试会如实报错。

**2026-11-15 本地候选版**：新增 Windows 独立新盘自动安装、驱动与 Agent 连接配置，统一 Guest 管理员命令/桌面控制接口，以及 CPU/内存实时监控。安装页可自定义运行内存、虚拟 CPU 数量和受支持的大小核调度偏好。见 [自动安装](docs/WINDOWS-AUTOMATIC-INSTALL.md) 和 [控制与资源配置](docs/GUEST-CONTROL-AND-RESOURCES.md)。源码回归与实际系统验收分别记录，不把接口存在当成已完成所有系统实测。

**网络与数据包**：Windows 标准虚拟机新增实际网络核验、按 VM 切换隔离/NAT、限时限量 PCAP 抓包与导出，所有已授权 MCP agent 共用同一接口。新装 Windows 默认离线，现有运行中环境保持原模式。入口是“我的电脑 → 详情 → 网络与数据包”；[操作、接口与验收范围](docs/NETWORK-ANALYSIS.md)。

**项目通用接口**：除标准MCP外，项目本身可通过本机HTTP `/api/v1/tools`、`/api/v1/call` 调用同一工具层，无需Codex中转。随包提供零依赖Node客户端与抓包示例，Python/Rust也可按JSON合同接入；见 [项目API](docs/PROJECT-API.md)。

**历史抓包清理**：工作台“详情 → 网络与数据包”支持多选、全选已结束和批量确认删除；Agent和项目后端使用同一 `agentos_capture_delete_many` 接口（单条接口仍保留）。每批最多100条，逐条报告删除、跳过和失败；正在采集的自动跳过且不停止，已导出的副本保留。

**插件市场上传**：当前候选包为 `agentos-2.0.0-marketplace-capture-batch-delete-20261115.zip`。根目录清单、后台字段和上传范围见 [插件市场上传说明](docs/MARKETPLACE-PACKAGE.md)。本地构建不会自动更新已安装插件或发布到市场。

**Linux 图形桌面**：Debian 12 / Ubuntu 24.04 的 QEMU 云镜像可自动安装 Xfce、文件管理器、浏览器、终端与中文字体，默认 1920×1080。新装时可选图形桌面；已有环境在“我的电脑”点击“安装图形桌面”，就绪后点击“打开桌面 · TigerVNC”。安装需要 NAT 联网，必要时正常重启这台 Linux，请先保存文件。关闭查看器后可重新连接。桌面使用普通用户，root SSH 管理能力保留；[使用与验收范围](docs/LINUX-DESKTOP.md)。

Windows 11 标准虚拟机默认用随包的 **TigerVNC** 打开桌面，关闭显示窗口后 Windows 仍继续运行。在“我的电脑”点击 **打开桌面 · TigerVNC** 可重新连接，无需重启 Guest。升级前已经运行的旧 QEMU 窗口须先保存文件、正常停止并重新启动一次，才能切换到新的默认显示方式。通道仅限本机，随机密码认证，双向剪贴板关闭；查看器取消鼠标事件限频并显示本地系统指针。此显示优化不等于 GPU 加速，仍受宿主内存和软件显卡性能限制。

**新建 Windows 的显示默认值**：Windows 宿主上新建目录中的 Windows 10 / 11 x64 虚拟机，使用 QXL、TigerVNC 高 DPI 感知、独立光标及 USB 绝对定位鼠标，默认 4 核 / 4 GB，首选 1920×1080。插件会自动生成只读驱动配置盘，Windows 安装程序通过应答文件预装随包的官方签名 QXL 驱动，无需逐台启动 MSI。原始 Windows ISO 保持原位；选择“自动安装并连接”后，由工作台的一次许可确认授权新盘安装、账户和连接配置，保留手动安装选项。旧虚拟机记录保留原显示配置，不会在启动时自动更换显卡。

> 为 agent 提供独立的沙箱环境。只有在所有者明确授权后，才允许环境内 **root 执行任意命令**；
> VM/容器隔离降低宿主风险，但不能保证宿主绝对不受影响。插件编排代码不包含操作系统镜像，
> 操作系统/镜像由用户自选安装（安装流程做到一条命令或一次下载校验）。

适用于 **CetaMesh Desktop（经 DSH）**，同时也兼容**任何支持 MCP 的 agent 软件**
（Claude Desktop / Claude Code / Codex CLI / Cline / Cursor / 其它 MCP 客户端）。
自带 **Rust/egui 原生控制台窗口**（与 CetaMesh Desktop 壳同款技术栈，非网页），
品牌视觉与项目统一。CetaMesh 原生 System Host 需要单独的 Core 端适配与授权，不等于现有 MCP 注册。

**2.0 升级提示**：为避免旧版“注册 MCP 即可执行 root / 删除环境”的风险，独立 MCP、CLI 和本地控制台默认只读。
此前依赖自动创建、执行、删除的客户端必须由所有者显式重新启用。升级前请备份 `AGENTOS_HOME`；
旧 WSL 发行版记录不具备所有权证明，禁止删除和执行，等待受控迁移。原有环境数据不会自动删除。

---

## 0. 原生控制台（推荐入口）

**2026-11-07 工作台更新**：原生窗口已重新编译为 2.0.0，提供白色 / 黑色主题，保留 CetaMesh 绿色强调色。
日常流程改为 **环境准备 → 安装系统 → 我的电脑**，安装页直接显示运行内存、CPU 核数和核型偏好。

侧栏或设置页可切换主题并自动记忆。设置页可保存默认安装位置；安装完整虚拟机时可单独选择文件夹，
使用原生「浏览」按钮选择本地 ISO / 云镜像。每台新 QEMU 在所选位置建立独立子目录，镜像、磁盘、密钥、日志一起保存；
本地云镜像复制后仍须通过所选系统的当前官方校验。Docker 数据位置由 Docker Desktop 管理。
详见 [主题与安装位置验收](docs/THEMES-AND-STORAGE-2026-11-07.md)。

1. 双击 `console.cmd`，打开「环境准备」检查 QEMU、Docker、WSL2 和 OpenSSH。
2. 勾选缺少的组件、检查安装计划并确认，再点「一键配齐所选环境」。系统组件会请求 Windows UAC 授权；
   安装完成后重新探测，Docker 可能还需手动启动并接受其首次许可，WSL 可能需要你自行重启电脑。
3. 在「安装系统」选择推荐的 Ubuntu / Debian，允许本次控制台管理 Guest，确认镜像下载后点「安装并启动」。
   后台任务展示创建、启动、连接验证进度，切页不打断下载；仅通过 Guest 连接检查后显示「已就绪」。
4. Windows / 其他兼容系统在展开项中；Windows 需要合法官方 ISO，可选择自动完成安装与连接，默认切换到 4 GB / 64 GB。Windows 10 / 11 先准备标准主机，提供 QXL 高清显示模块、TPM 2.0 与 UEFI Secure Boot；签名显示驱动由安装程序自动预装。

自动 Windows 安装通过身份、桌面和文件读回检查后会自动弹出安装盘，后续从系统盘启动；手动安装可在「我的电脑 → 详情」弹出安装盘。自动安装使用随包的离线驱动和 OpenSSH，默认隔离网络。需要互联网时，先停止该电脑，再在详情中设置 NAT 并启动；启动后以实际网络核验结果为准。设置按电脑单独保存，不影响其它环境，也不会自动改动现有测试机的网络。

安装页另有 Android 和 iOS 接入入口：Android 使用官方 SDK/JDK 与系统镜像；iOS 需要远程 Mac、完整 Xcode 和 iOS Simulator 运行时。暂无 Mac 时可先准备连接配置，Windows 本机不运行 iOS。移动设备真实开机验收范围见上述报告。

本次本地 Guest 权限只作用于当前控制台引擎，不改外部 MCP 配置；可在安装页关闭。关闭窗口不会停止后台引擎。
一键准备仅自动安装 Windows 的固定组件；其他宿主平台显示官方手动指引。程序仍需要已安装 Node.js 18+。
WSL 本轮仅准备运行组件，不接管既有发行版。详见 [界面与安装流程验收](docs/CONSOLE-UX-2026-11-07.md)。

**2026-11-07 实机续验**：本机 Docker Engine 29.9.2、WSL 3.0.1.0、QEMU 11.1.0 均已探测可用；
Docker 与 QEMU Ubuntu 已经通过插件实际创建、启动、root 执行、文件写读与停止后重启保留数据检查。
另建的独立 WSL Ubuntu 也通过安装与重启检查，但不纳入插件资产接管。QEMU 当前使用 TCG，首次启动较慢。
带 HTTP(S) 代理的镜像下载需要 Node.js 24.14+；本机使用 24.19.0。详见 [真实环境验收](docs/REAL-ENVIRONMENT-2026-11-07.md)。

**Windows：双击 `console.cmd`**（macOS/Linux：`./console.sh`）。即可打开原生 egui 窗口：
侧栏导航（我的电脑 / 安装系统 / 环境准备 / 设置）+ 内容区。

- **架构与 CetaMesh Desktop 同构**：Rust/egui 原生窗口（`AgentOSConsole.exe`，约 4MB）
  + Node 本地引擎（`node ui.mjs`，仅 127.0.0.1 JSON API，**不渲染任何网页**）；
- 引擎发现协议：引擎启动时把 `{port, token, pid}` 原子写入 `<数据目录>/console.json`，
  原生窗口据此连接；引擎不在时窗口自动经 `cmd /c node` 拉起（日志 `engine.log`，尽力而为）；
- **总览**：三后端状态卡 + 环境卡（实时状态；启动/停止/删除/详情），选中环境内嵌二级面板：
  root 命令控制台、快照（创建/列表/恢复）、QEMU 启动日志、guided 环境 Attach（写操作需所有者 opt-in）；
- **新建环境**：后端标签 → 官方镜像目录卡片（整卡可点）→ 可选项 → 一键创建
  （QEMU 自动下载官方镜像并校验、WSL 可代跑 `wsl --install`）；
- **设置**：数据目录与版本、三目标 MCP 注册管理（注册/重写/卸载，实时状态探测）。

控制台与 MCP server、CLI 使用相同的工具分发与注册表锁。`console.cmd` 默认启动只读引擎；
所有者可在界面中允许本次本地引擎管理 Guest，也可在启动前设置 `AGENTOS_UNMANAGED_ALLOW_ROOT=1`，或用 `node ui.mjs --allow-unmanaged-root` 显式启用。

**源码与构建**：窗口源码在 `console-rs/`（依赖 eframe/egui/ureq/serde_json）。
Windows 交付包已带预编译 `AgentOSConsole.exe`；其它平台：

```bash
cd console-rs && cargo build --release && cp target/release/AgentOSConsole ../
```

命令行入口（不经窗口）仍然可用：`node cli.mjs doctor`。

---

---

## 1. 它是什么

AgentOS 以 MCP stdio server 形式运行（零 npm 依赖，Node ≥ 18）。agent 拿到一组 `agentos_*` 工具：

| 工具 | 作用 |
| --- | --- |
| `agentos_status` / `agentos_backend_list` | 总览 / 三后端探测（含缺失安装指引） |
| `agentos_env_create` | 创建环境（按需从官方源获取镜像，见下） |
| `agentos_env_start` / `stop` / `delete` | 生命周期（delete 需 `confirm:true`） |
| `agentos_exec` | 默认账户执行命令；`privileged:true` 使用经验证的 Guest 管理员/root 通道 |
| `agentos_control_status` | 检查目标系统的控制能力与限制 |
| `agentos_runtime_status` | 目标 QEMU 实时 CPU、宿主驻留内存和运行状态 |
| `agentos_desktop_screenshot` / `agentos_desktop_input` | 截图及图形桌面操作，遵守同一 VM 授权范围 |
| `agentos_read_file` / `write_file` / `list_files` | 环境内文件操作（正文不经命令行；Windows 写入使用 SFTP，Linux 使用 stdin） |
| `agentos_snapshot` | 快照 create / restore / list |
| `agentos_env_logs` | QEMU 启动串口日志（排障） |
| `agentos_env_attach` | 引导式环境装好 OS 后登记 SSH 端口 |

### 三后端 × "所有系统"

| 后端 | 宿主 | 客户机形态 | 安装方式（"简单"承诺） |
| --- | --- | --- | --- |
| **WSL2** | Windows | Linux 发行版（完整系统） | `wsl --install -d <发行版>`，插件可代跑 |
| **Docker** | Win / Linux / macOS | 容器（最轻） | 检测缺失时给出 winget/brew/apt 指引 |
| **QEMU** | Win / Linux / macOS | 完整虚拟机（Linux 全自动；Windows 引导式） | Linux 云镜像自动下载+官方校验清单验证+cloud-init 免交互装机 |

镜像目录：`catalog/images.json`（只收录官方源 + 官方校验清单；URL 随上游滚动，
版本漂移时请更新该文件——条目带注释字段，欢迎补充发行版）。

## 2. 安全模型（先读这段）

- **"无限制"的边界是沙箱本身**：环境内没有能力审批、没有命令白名单、一律 root——
  但存在虚拟化逃逸、镜像漏洞、网络及误配置风险，不能以“宿主必然安全”为前提。
- **独立 MCP 默认只读**：`agentos_status`、`agentos_backend_list`、环境列表、日志、文件读取和快照列表可用；
  创建/启动/停止/删除/exec/写文件/快照创建或恢复默认拒绝并返回 `UNMANAGED_ROOT_DISABLED`。
  所有者可用 `AGENTOS_UNMANAGED_ALLOW_ROOT=1` 或在安装器上显式传 `--allow-unmanaged-root` 开启。
  该开关只作用于独立 MCP/CLI/控制台，**不会授予 CetaMesh Core 托管权限**。
- **默认零暴露**：
  - Docker：不挂载宿主目录，去除全部 Linux capabilities，禁止提权、默认断网并限 CPU/内存/PID；
  - QEMU：用户态网络（slirp），SSH 端口转发只绑 `127.0.0.1`，无宿主目录直通（无 virtfs/9p/`file=fat:`）；
  - WSL：不能视为安全虚拟机隔离（发行版可能访问 Windows 文件系统）；旧发行版和未证明归属的发行版拒绝高风险操作。
- **QQ 侧不受影响**：CetaMesh 的 QQ 会话 agent（whale-chat 等预设）有独立工具白名单与桥接硬拦截，
  本插件注册的是 DSH profile 级 MCP server——是否对某类会话可见由该会话 preset 决定，工具不会出现在 QQ 白名单里。
- **镜像供应链**：QEMU 云镜像下载后必须通过官方校验清单（SHA256SUMS / CHECKSUM），
  失配即删件报错（fail-closed），绝不使用未校验镜像。
- 环境注册表在 `~/.agentos/registry.json`（可用 `AGENTOS_HOME` 改），损坏时报错不静默清空；
  多个 agent 软件同时操作时用锁文件串行化。

## 3. 安装（插件注册，三种目标任选）

前提：机器上有 Node ≥ 18 与本插件目录（本目录即插件本体，可整体拷贝到任何位置）。

```bash
# 注册进 CetaMesh Desktop（DSH）——写 ~/.dsh/profiles/web/cordis.patch.yml 自己的标记块
node install.mjs --target dsh

# 注册进 Claude Desktop（claude_desktop_config.json 的 mcpServers.agentos）
node install.mjs --target claude

# 注册进 Codex CLI（~/.codex/config.toml 的 [mcp_servers.agentos]）
node install.mjs --target codex

# 打印通用 MCP 配置片段（Cline / Cursor / 其它 MCP 客户端手工粘贴）
node install.mjs --target generic

# 以上全部（dsh + claude + codex）
node install.mjs --target all
```

通用 MCP 注册三元组（任何客户端都认这个形状）：

```json
{
  "command": "node",
  "args": ["<插件目录>/server/index.mjs"]
}
```

- 幂等：重复执行无变化；`--uninstall` 只删自己注册的条目（绝不碰其它配置）；
  每次写前自动备份（`*.agentos-bak-<时间戳>`）。
- `--profile web` 可换 DSH profile；`--home <dir>` 可为该 agent 固定 `AGENTOS_HOME`。
- `--allow-unmanaged-root` **仅在所有者明确传入时**将高权限启用写进当前客户端 MCP 配置；
  默认安装只读。迁移旧配置时请重新运行安装器，确保旧注册项不保留未审查的权限。
- 注册后**重启对应 agent 软件**生效。

## 4. 快速开始

```bash
# 体检：看本机三后端可用性与安装指引
node cli.mjs doctor

# 下列操作需要所有者显式授权，当前终端设置高权限开关后再运行
AGENTOS_UNMANAGED_ALLOW_ROOT=1 node cli.mjs create --backend docker --image ubuntu:24.04
AGENTOS_UNMANAGED_ALLOW_ROOT=1 node cli.mjs exec --id <env> -- "uname -a && whoami"   # root

# 起一台完整 Ubuntu 虚拟机（QEMU，首次开机自动装机，约数分钟）
AGENTOS_UNMANAGED_ALLOW_ROOT=1 node cli.mjs create --backend qemu --catalogId qemu-ubuntu-24.04
AGENTOS_UNMANAGED_ALLOW_ROOT=1 node cli.mjs start --id <env> --waitMs 600000
AGENTOS_UNMANAGED_ALLOW_ROOT=1 node cli.mjs exec --id <env> -- "cat /etc/os-release"
```

上述环境变量示例适用于 bash。Windows cmd 可以先 `set AGENTOS_UNMANAGED_ALLOW_ROOT=1`，PowerShell 可设置
`$env:AGENTOS_UNMANAGED_ALLOW_ROOT='1'`。如果要让 MCP 客户端有权创建/执行，须由所有者使用
`node install.mjs --target <目标> --allow-unmanaged-root` 注册并重启客户端。

注意 Docker 在 2.0 默认断网，拉取镜像由宿主 Docker daemon 完成，但容器内 `apt install` 等访问网络的命令不可用；
联网需在未来版本设计独立的网络授权策略。

## 5. Windows 客户机（引导式安装）

微软官方 ISO 无法脚本化直链下载，因此 Windows 客户机走引导式（其它 OS 也可这样装）：

1. 从 `catalog/images.json` 里 `guided` 条目给出的官方页面下载 ISO；
2. `agentos_env_create { backend: "qemu", catalogId: "qemu-windows-11-eval", isoPath: "<ISO 路径>" }`；
3. `agentos_env_start` —— 会弹出显示窗口，在窗口里正常安装 Windows；
4. 装好后启用 OpenSSH Server（PowerShell：`Add-WindowsCapability -Online -Name OpenSSH.Server*`、
   `Start-Service sshd`、`Set-Service sshd -StartupType Automatic`）；
5. `agentos_env_attach { id, sshPort }`（sshPort 用 start 返回值）——此后 `agentos_exec` 可用。

## 6. 已知边界（诚实声明）

- **CetaMesh 原生安装尚未交付**：本目录可通过 DSH/通用 MCP 注册使用；正式的 System Host 插件安装、权限管理、UI
  需要 CetaMesh Core 侧配套实现并完成 Windows 真机验收；不能用 Extension v1 的普通插件机制直接提权。
- **打包发布**：注册条目的 command 是安装时的绝对 `node` 路径与插件路径；若插件目录移动，
  重跑 `install.mjs` 即可（幂等更新）。SEA 打包形态的宿主需自备 Node。
- **QEMU 无硬件加速时**自动降级 TCG（纯软件模拟，慢 5–10 倍）；Windows 需在 BIOS 开 VT-x 并启用
  "Windows 虚拟机监控程序平台"才能用 WHPX。
- **快照**：WSL=整发行版 export/import（大而慢）；Docker=commit；QEMU=qemu-img 内部快照（需停机）。
- QEMU `guided` 环境在 attach 之前 exec 不可用（这是设计而非缺陷）。
- 本插件与项目零代码耦合：不改 `src/`、不进 `npm test` 聚合器，测试自包含（`node test/run.mjs`）。

## 8. CetaMesh System Host 候选接口与源码包

`agentos.system.json`、`categories.json` 和 `contracts/agentos-managed-v1.json` 定义拟议的 CetaMesh 原生 Agent OS 插件类型。
**当前 Host Loader / 插件中心不保证识别该描述符**；在 Core 适配完成、真实验收通过前应当保留
`status: proposal-requires-host-loader`。`server/managed/stdio.mjs` 不提供外部 MCP 工具，启动必须由可信 Core
传入独立数据目录与一次性会话密钥；不能凭模型输入授予本人或 Owner 身份。

详见 [安全与验收](docs/SECURITY-AND-ACCEPTANCE.md) 和 [更新记录](CHANGELOG.md)。候选包构建：

```bash
node test/run.mjs
node test/package.mjs
node scripts/package.mjs --output /tmp/cetamesh-agentos-plugin-2.0.0.zip
```

包内包含源文件、Rust 控制台项目、**由本轮源码重新构建的 Windows exe**、清单及 `SHA256SUMS`；
包外 `.sha256` 用于完整性核对。构建不会下载/安装系统镜像，也不会触碰现有虚拟机或用户环境。

## 7. 自包含测试

```bash
node test/run.mjs
```

覆盖：原子写/锁/下载校验、注册表并发与 fail-closed、三后端命令构建器安全断言
（无宿主挂载 / hostfwd 只绑环回 / 无 shell 拼接）、ISO9660 seed 往返解析、
工具分发离线全链路（fake 进程）、安装器幂等与卸载、MCP server 真实子进程握手。
