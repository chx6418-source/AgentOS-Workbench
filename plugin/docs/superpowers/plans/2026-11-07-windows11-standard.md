# Windows 11 标准安装与鼠标修正计划

Owner 明确选择补齐标准安装环境，禁止以跳过硬件检查替代。原 ISO、系统磁盘保留。录屏第二个问题经 Owner 确认为鼠标轨迹异常。

事实：Windows QEMU 11.1.0 的 `-tpmdev` 不可用；QEMU 源码明确 TPM emulator 仅 POSIX。当前虚拟机使用默认 BIOS、virtio 存储和相对鼠标，缺少 Win11 所需的 UEFI/TPM。WSL2 与 WSLg 已存在，宿主 Intel Core Ultra 5 245KF。

方案：独立专属 WSL2 Ubuntu host，安装 Ubuntu 官方 qemu-system-x86/qemu-system-gui、swtpm、OVMF。Linux QEMU 使用 Q35、UEFI Secure Boot 和 Microsoft 密钥模板、独立持久化 TPM2、原生 SATA 磁盘及 USB 绝对定位。窗口经 WSLg 显示；TCG 可用，不改宿主固件与 Windows 安全设置。既有 Windows 环境仅在停止后切换运行方式，磁盘不重建。

- [x] 鼠标：guided 配置 USB tablet，原生 Windows 图形参数明确禁 OpenGL；回归检测设备与相对捕获缺陷。
- [x] 主机准备：独立发行版 `agentos-qemu-host-20261107`，记录本地 Owner 所有权绑定；验证 TPM/UEFI/WSLg；网络下载只使用 Ubuntu 官方包源。
- [x] 固定 Linux runner：标准库 Python，读取受限 JSON 配置；受控目录/ID、进程身份验证、TPM持久化、固件副本、QMP仅使用本机 Unix socket，不共享宿主目录到 Guest。
- [x] Node 适配：仅 Windows11 标准 profile 使用该 runner；权限/启动/停止/状态/日志按真实 Linux PID 校验。既有 MCP 托管接口不扩展宿主路径字段。
- [x] 产品流程：Windows11安装前检测标准host，缺项可本地准备并给出清晰原因；已存在的 Windows11环境可继续启动。标准环境下的快照/恢复先拒绝，避免遗漏 TPM/NVRAM。
- [x] 实机：Owner 完成图形安装；修复缺失 EFI 后从系统盘进入 OOBE。原 ISO 与 NTFS 保留，未关闭 Secure Boot。Owner 请求联网后，单台 VM NAT 已建立外部 HTTPS。
- [x] Node/Rust/Python回归、独立审查、更新入口与说明；新 ZIP 与哈希通过包检查。

增补：Android 与远程 Mac iOS Simulator 接入代码和独立测试完成。暂无 Mac，不声称 iOS 实机验收；Android SDK/设备真实开机未验收。详细范围见 `../../STANDARD-AND-MOBILE-2026-11-07.md`。

边界：WSL host 是 Owner 本地虚拟化服务，不将其它发行版收为 Guest；不改变 Docker、全局 WSL配置或终止其它发行版。TPM状态随VM保留；修复不能以“进程启动”冒充“系统完成安装”。
