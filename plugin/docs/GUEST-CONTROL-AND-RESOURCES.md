# Guest 控制与资源配置

本次新增统一 MCP 接口，Codex、Claude、CetaMesh 等支持 MCP 的客户端使用相同协议。客户端需启用 AgentOS，并获得目标虚拟机的管理授权；已有单 VM 白名单不会被静默扩大。Guest 内连接配置由新装流程完成，宿主机权限和 CetaMesh Core 授权合同保持原有边界。

Codex 注册器会同时开放新增的监控与桌面工具。Codex、Claude、CetaMesh DSH 及通用 JSON 注册共用同一套权限参数：`--allow-unmanaged-root` 开放 Guest 管理操作，`--env-id <id>` 可重复指定虚拟机，`--transfer-root <完整路径>` 指定文件交换目录。指定 `--env-id` 时范围只包含列出的电脑；所有者明确授权全部现有及未来本地虚拟机时，可省略该参数，后续新建系统无需逐台修改客户端配置。已经运行的 MCP 客户端需要重新连接，才能重新读取工具列表和注册范围。

| 工具 | 用途 |
| --- | --- |
| `agentos_control_status {id}` | 返回该系统已配置的控制通道与明确限制；配置存在不等于当前在线 |
| `agentos_runtime_status {id}` | 读取目标 QEMU 的实际运行状态、CPU 采样、宿主驻留内存和配置内存 |
| `agentos_exec {id, command}` | 默认连接账户执行命令 |
| `agentos_exec {id, command, privileged:true}` | 实测管理员/root 身份后执行 Guest 系统管理命令 |
| `agentos_desktop_screenshot {id}` | 返回 PNG 图像内容及分辨率 |
| `agentos_desktop_input {id, action, ...}` | 明确的点击、移动、按键、文本或滚动操作；例如 `{id, action:"click", x:100, y:100}`，支持范围由后端决定 |
| `agentos_read_file` / `agentos_write_file` / `agentos_list_files` | 默认使用桌面账户；传 `privileged:true` 可管理系统目录与管理员文件 |
| `agentos_upload_file` / `agentos_download_file` | Windows 二进制传输也支持相同的 `privileged:true`，宿主路径仍限定在交换目录 |

Windows 自动安装使用普通账户 `agentos-lab` 作为桌面和默认 SSH 账户，独立 `agentos-recovery` 账户提供完整 Guest 管理员通道。命令、文本文件、目录和二进制传输共用 `privileged:true`；每次调用都重新验证管理员 SID 和实际权限，无需用户点击桌面 UAC。工具不限制 Guest 内管理员命令白名单。`agentos_control_status` 返回 `privilegeInterface`，明确可用工具、参数和权限级别，任何 MCP agent 都可据此调用。文本输入在当前桌面执行，锁屏或非活动会话拒绝输入。

例如安装系统软件时调用 `agentos_exec {id, command:"<PowerShell 命令>", privileged:true}`，读取系统文件时调用 `agentos_read_file {id, path:"C:/Windows/...", privileged:true}`。普通文件与桌面操作继续使用默认账户，避免文件落入另一个用户的桌面。管理员通道属于 Guest；Core 托管环境仍经 Core 授权。

Debian 12 / Ubuntu 24.04 的 Xfce 安装包含 `scrot` 和 `xdotool`，截图及输入在 `agentos-desktop` 的实际 X11 桌面执行，系统管理保留 root SSH。旧图形桌面若缺这些组件，需要重新准备桌面组件。Android 支持设备命令、文件、截图、点击及部分按键/ASCII 文本；`adb root` 是否可用取决于镜像，生产版或 Google Play 镜像不能承诺 root。官方 iOS Simulator 接入目前支持生命周期、应用安装和截图，不支持任意系统命令或内核 root；Windows 本机没有 iOS 虚拟化运行时。

## 安装时分配资源

完整虚拟机的安装页直接显示运行内存（MB）、虚拟 CPU 数量、磁盘容量和 CPU 调度选项。Windows 标准环境默认 4 核 / 4096 MB / 64 GB，支持 2–16 个虚拟核；普通原生 QEMU 支持 1–32 个虚拟核。Android 也可指定虚拟核数和内存。Docker 使用容器 CPU/内存限额。WSL 发行版的 CPU 设置由共享 WSL 主机管理，iOS Simulator 由远程 Mac 管理，不能伪装成独立虚拟机的资源配额。

“性能核偏好（大核）”和“能效核偏好（小核）”只在 Windows 原生 QEMU 且宿主报告不同 CPU 能效等级时启用。应用对象是刚启动并验证身份的那一个 QEMU 进程。调用 Windows CPU Sets 后再读回核集合；应用失败会明确报错。它是进程调度偏好，不是独占物理核心，也不是把每个 vCPU 永久硬绑定到某一个物理核。

Windows 11 标准环境运行在专属 WSL 主机中，无法可靠地把一台嵌套 QEMU 的 vCPU 映射到宿主大小核，因此该环境只能选择“自动调度”。界面和 API 均拒绝不支持的核型选择，不修改整台 WSL/vmmem 或宿主进程的亲和性。Windows CPU Sets 语义见 [Microsoft 文档](https://learn.microsoft.com/en-us/windows/win32/procthread/cpu-sets)。

## 实时状态

“我的电脑”约每 2 秒刷新一次占用，超过 10 秒的旧采样隐藏并重新获取。CPU 按该 QEMU 进程 CPU 时间增量除以采样时长与分配核数计算，包含设备模拟开销，可能超过 100%。内存显示 Linux RSS 或 Windows 工作集，与配置内存分开。当前没有伪造客户机内部已用内存；该项 API 值为 `null`。

首次采样、无法验证 PID、后端不支持或采样失败都显示未知/等待，不能当成 0%。标准 Windows 另通过 QMP 区分运行、暂停和睡眠。旧原生 QEMU 进程若缺少本次新增的身份标记，需在用户正常重启后才可采样。不会为了监控而重启已有虚拟机。底层指标与已知限制见 [runtime-metrics.md](runtime-metrics.md)。
