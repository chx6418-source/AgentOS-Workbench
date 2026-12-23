# Windows 11 标准主机与移动设备接入

## Windows 11 实际状态

Windows 原生 QEMU 缺少 TPM emulator，使用专属 WSL2 发行版运行 Ubuntu 官方 QEMU 8.2.2、OVMF 与 swtpm。该主机仅用于 AgentOS 的虚拟化，不接管其它 WSL 发行版。已实际启用 KVM、TPM 2.0、带 Microsoft 密钥的 Secure Boot 固件、SATA 系统盘与 USB 绝对定位 Tablet。初期为 6 GB 内存、2 核、64 GB 磁盘；后续经 Owner 同意调整此 VM 为 4 GB、4 核，磁盘保留。

既有 Windows 系统盘和 ISO 均保留。Owner 完成图形安装后遇到重启返回安装器：检查发现系统 GPT/NTFS 内容完整，但 EFI 分区只生成 BCD，未复制启动程序。安装日志显示选择了 `EFI_EX/bootmgfw_EX.efi`，而该安装镜像中没有对应文件。修复前保存 qcow2 回滚快照、完整 EFI 分区及 TPM/NVRAM；只将已安装 Windows 自带的引导文件补齐到 EFI，保留原 BCD，未重装 Windows，未关闭 Secure Boot。

Owner 的 19:26 截图已确认进入 Windows 首次设置的联网步骤。启动配置改为硬盘优先，安装盘支持显式弹出且持久化，原 ISO 文件不删除。工作台「我的电脑 → 详情 → 安装已完成 · 弹出安装盘」。标准主机使用 QMP 安全弹出，不强制弹出锁定光驱；其它 QEMU 需要先停止。

## 联网

原配置 `restrict=on` 会阻止 Guest 访问互联网。默认隔离保留；本次根据 Owner “没网络”的请求，仅将报告问题的 Windows VM 保存为 `networkMode: internet`，正常关机后使用 NAT 重新启动。实际连接表中 Guest `10.0.2.15` 已建立外部 HTTPS 连接，DNS 查询已发出；WSL 主机访问 Windows `connecttest.txt` 返回 200 和预期内容。未代替 Owner 登录 Microsoft 账户或完成首次设置。

工作台「我的电脑 → 详情」显示网络模式。先停止该电脑，再选择「启用 NAT 联网」或「切换为隔离网络」，随后启动。联网经 QEMU 用户态 NAT，不设置网桥或共享目录；SSH 转发仍只监听 127.0.0.1。NAT 联网也允许 Guest 主动访问其可达的网络与主机服务，不应描述为网络隔离。此配置仅提供给独立 Owner 本地界面，拒绝受管 Core 环境，默认不为其它 VM 开放网络。

主机运行器对同一 VM 的操作使用 Linux 跨进程文件锁，校验 PID/starttime/名称。停止等待正常关机，不自动强制断电；进程退出状态不会误报为其它活进程。安装 ISO 移动后仍允许查询、停止及弹出，重新挂载启动则需要有效 ISO。标准主机的快照/恢复先拒绝，因为仅磁盘快照不足以覆盖 TPM 与 NVRAM。

## Android 与 iOS

Android：官方 SDK Emulator 独立 AVD，支持自定义数据位置、内存、启动/停止、设备 shell、文件、APK 安装与截图。需已安装 Command-Line Tools、兼容 JDK；明确接受 SDK 包许可后可安装 Emulator、Platform-Tools 和所选系统镜像。默认非 root，当前未做真实 Android 开机验收，软件加速回退不保证可用。详见 [Android 接入](ANDROID-SUPPORT.md)。

iOS：Windows 经严格主机密钥核验的 SSH 连接 Mac 上官方 Xcode Simulator，配置地址/用户/端口及已有认证文件，检测运行时，创建和管理专属模拟器、安装远程 Mac 的 Simulator `.app`、截图。实时交互使用 Mac 远程桌面。没有 Mac 时清楚显示未连接，不声称 Windows 本机运行 iOS；不提供 Mac 通用 shell。Owner 暂无 Mac，真实 Mac 连接/开机/应用安装未验收。详见 [iOS 接入](IOS-SUPPORT.md)。

## 桌面资源调整

Owner 反馈整体卡顿后，实测宿主约 16 GB RAM，采样时仅余 0.6–0.8 GB、存在换页；Windows Guest 空闲时约用已分配 6 GB 的 32%。KVM 正常，SSD 采样无持续磁盘队列。经 Owner 明确允许保存文件并重启，备份旧配置后，仅将此 VM 调整为 4096 MB、4 核，正常关机重启；QMP 实测单 socket、4 core、4 vCPU、4096 MB。WSL 工作集由约 6.6 GB 降到 4.5 GB，NAT、原系统盘、TPM/NVRAM 和已弹出的 ISO 状态保留。

标准运行器修复忽略已保存 CPU 数、固定 2 核的问题：读取 `smp`，只接受 2–16 的整数，并生成单 socket、对应 core 数、每核一个线程；缺省记录仍用 2 核。KVM 与 TCG 一致。CPU 专项 8 项、Node 全量 112 项通过，独立审查通过。当前资源优化不等于已经实现 Windows Guest 的 GPU 直通；软件图形显示仍需单独评估，不能承诺所有操作都无卡顿。

## 验证与交付边界

### 新安装 Windows 的默认高清配置

Windows 宿主上新建目录中的 Windows 10 / 11 x64 环境，显式记录 `qxl-fullhd-v1` 配置：QXL、TigerVNC 高 DPI 感知、USB 绝对定位鼠标，默认 4 核 / 4 GB，首选 1920×1080。旧记录没有该标记时保留原显卡，不会在启动时自动升级。

随包的官方 QXL INF/CAT/SYS 经固定 SHA-256 校验后，生成独立、只读、不可启动的配置 CD。Windows Setup 自动发现 `AUTOUNATTEND.XML`，在 windowsPE 阶段将签名驱动加入目标驱动存储，并在 specialize/oobeSystem 阶段请求全高清。产品密钥页显式保留，许可条款仍需用户确认；不创建账户、自动登录、分区或关闭安全功能。缺失/损坏的驱动包或生成介质会在创建/启动前报错。弹出安装盘时一并正常弹出驱动盘，原文件保留，之后不再挂载。

本机全新安装日志已确认 QXL 驱动包签名验证成功，自动注册为 `oem0.inf` 并进入 DriverStore。实测中还发现自备旧 ISO 的独立启动兼容问题：安装日志选择 2023 PCA 的 EX 引导文件，但目标镜像没有 `Windows/Boot/EFI_EX/bootmgfw_EX.efi`，导致 EFI 分区只有 BCD，没有引导程序。该问题与驱动暂存成功分别记录；请优先使用最新完整官方 ISO。验收仅为这张测试磁盘补齐其自身有效微软签名 EFI 文件，未更改 Secure Boot、TPM 或 NTFS，不把该测试修复当作产品已覆盖所有旧 ISO 的自动引导修复。

完成这项测试介质的引导补齐后，Windows 11 在首次国家/地区设置页面自动显示为 1920×1080；被动共享 RFB 检测收到可见的 41×39 独立光标。期间没有运行 MSI、没有手动改变分辨率、没有创建账户或设置隐私。两张只读光盘通过真实产品接口正常弹出，`installationMediaAttached=false` 持久化。Windows 10 已覆盖同一创建与介质回归，未另做一次完整安装。

### 既有虚拟机 QXL 显示验收

针对 Windows 11 中固定 1280×800、分辨率选择不可用和指针随画面更新的问题，增加显式 `graphics: "qxl"` 配置；标准 VGA 仍为缺省/回退选项。QXL 使用 32 MB VGA 显存并提供 1920×1080 首选模式，仍经 TigerVNC 显示。专属主机准备流程补齐 Ubuntu 官方 `qemu-system-modules-spice`；缺少模块时在任何固件/TPM 修改前失败。

需另外安装 [SPICE 官方 QXL WDDM DOD 0.21 x64 驱动](https://www.spice-space.org/download/windows/qxl-wddm-dod/qxl-wddm-dod-0.21/)。本地验证 MSI 的 Red Hat 签名及驱动 CAT 的 Microsoft Windows Hardware Compatibility Publisher 签名均 Valid，Windows SDK 内核策略目录校验通过；不关闭 Secure Boot 或启用测试签名。该版本较旧，其他 Windows 版本仍需单独兼容性验证。

本机 Windows 11 已在用户授权下完成正常重启和签名驱动安装。分辨率选择恢复可用，1920×1080 已保留；被动共享 RFB 检测确认实际画面为 1920×1080，并收到可见的 32×32 独立光标。用户已确认“更清晰，鼠标也平滑了”。TigerVNC 启动时默认设置进程级 `__COMPAT_LAYER=HIGHDPIAWARE`，避免 Windows 位图放大；不修改宿主机全局缩放。关闭查看器、通过工作台“打开桌面 · TigerVNC”重新连接后，高清桌面和独立光标保持有效。关闭显示窗口不会关闭虚拟机。该结果不代表已测得稳定帧率，也不提供 GPU 3D 加速。

此配置不等于 GPU 直通或 3D 加速。运行中的 VM 须经 Owner 保存文件并同意正常重启后切换；回退也正常停止再启动。驱动介质仅在安装验收期间只读挂载，不进入发布包或更改原 Windows 安装 ISO 的弹出状态。

Node 全量、Rust 界面测试及 release 构建、Python 主机运行器测试和 ZIP 成员/哈希检查分别执行；命令结果保存在外层 `acceptance`。自动测试覆盖网络显式授权与持久化、环回 SSH、启动顺序、ISO 弹出和源文件保留、移动设备归属和认证边界。测试不代替 Android 或 Mac 实机验收。

本轮结果：Node 111 PASS / 0 FAIL，受管接口另有 14 PASS / 0 FAIL；Rust 8 PASS / 0 FAIL、release 构建通过；Python 7 PASS；打包检查 74 个成员全部通过哈希及数据排除检查。标准主机、启动盘与联网代码独立审查的问题均已修正并复核。新版 `AgentOSConsole.exe` 已替换原入口，旧文件备份在外层验收目录。

安装镜像、磁盘、EFI/TPM 备份、认证配置、运行时状态和日志均不打入 ZIP。Core 集成仍按 Owner 要求跳过；不将独立能力误报为已完成 Core System Host 集成。
