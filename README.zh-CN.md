# AgentOS Workbench

面向 AI Agent 和开发者的虚拟机工作台。

AgentOS Workbench 计划将虚拟机环境准备、运行管理、图形桌面操作和资源监控集中到一个工作台，并通过 Model Context Protocol（MCP）供兼容的 Agent 客户端调用。

[English](README.md)

## 项目用途

- **环境准备** — 为开发和测试准备操作系统环境。
- **虚拟机管理** — 在工作台中启动、停止、查看和管理环境。
- **图形桌面** — 在需要可视化操作时访问虚拟机桌面。
- **资源监控** — 查看后端能够提供的 CPU、内存等运行数据。
- **Agent 接入** — 通过 MCP 接口让兼容的客户端调用工作台功能。

## 仓库内容

- `plugin/` — AgentOS 2.0 MCP 插件源码：零依赖 Node.js 服务、CLI 与安装器、测试、契约、设计与验收文档，以及 `plugin/console-rs/` 中的 Rust/egui 原生控制台。服务支持 WSL2、Docker、QEMU、Android 与 iOS 后端，并包含 Windows、Linux 客户机辅助功能。
- `crates/workbench-ui/` — 可复用的 Rust 界面库，提供主题样式和资源数据显示组件。

本地发布包还包含编译后的 `AgentOSConsole.exe`，以及 `plugin/vendor/` 下固定的第三方运行组件（Win32-OpenSSH 服务端安装包、QXL 显示驱动文件和 TigerVNC 查看器）。这些发布二进制**有意未纳入本源码仓库**，仅保留对应的 README 与许可证声明。Windows 客户机自动安装和桌面查看器需要按这些说明获取并核验固定版本组件。

## 如何开始

Node.js 18 或更高版本可用于 MCP 服务、CLI、安装器与测试；原生控制台需要 Rust 工具链。

```bash
# Node.js 服务与插件测试（无需 npm install）
node plugin/test/run.mjs

# 原生桌面控制台
cargo test --locked --manifest-path plugin/console-rs/Cargo.toml

# 可复用的 workbench-ui 组件
cargo test --locked --manifest-path crates/workbench-ui/Cargo.toml
```

Node 测试包含对固定版本发布组件的校验；仅检出源码时，这些校验会报告缺少随包文件，其余测试可独立运行。`plugin/scripts/package.mjs` 的完整打包流程同样需要先把 `AgentOSConsole.exe` 和第三方组件放入对应位置，才能构建可分发的安装包。

## 当前状态

这是 AgentOS 2.0 工作台实现的初始公开源码快照。虚拟化后端是否可用取决于宿主操作系统和已安装的工具（例如 WSL、Docker、QEMU、Android SDK，或用于 iOS 模拟器的 Mac）。`plugin/docs/` 记录了各功能当前实现的边界和已经完成实测的环境。

## 参与协作

欢迎提交问题和文档建议。报告问题时，请附上宿主系统、操作步骤和版本信息。分享日志前请移除个人信息和本机路径。

## 许可证

仓库根目录的 `LICENSE` 为 GNU Affero General Public License 第 3 版。插件快照在 `plugin/package.json`、`plugin/cetamesh.plugin.json` 与 `plugin/LICENSE` 中声明 GPL-3.0-only；`plugin/vendor/` 下的第三方组件保留各自的许可证与声明。再分发或部署前，请核对各组件的适用许可。
