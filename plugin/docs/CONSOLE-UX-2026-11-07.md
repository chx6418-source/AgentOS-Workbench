# 原生工作台与安装流程更新

日期：2026-11-07（北京时间）。本轮按 Owner 要求优化界面和简化环境准备、OS 安装使用，继续跳过 Desktop Core 集成。

## 交互与视觉

- 原生 Rust/egui 工作台，导航为「我的电脑 / 安装系统 / 环境准备 / 设置」。仍只使用本机 JSON API，无网页 UI。
- 对齐本机 CetaMesh Core 的 `desktop-ui/src/theme/tokens.css`：暖纸底 #f1f0ea、表面 #fbfaf6、主文字 #2e3630、鼠尾草绿 #75937b、柔和描边 #e1e5dd。采用微软雅黑优先字体、统一宽度卡片和收起的高级配置。
- 默认推荐 Ubuntu 24.04 / Debian 12；展开后可见 Windows 与历史兼容条目。历史条目的下载地址未在本轮逐项联网验收。Windows 切换到 8192 MB / 64 GB，仍需自备官方 ISO。
- 本次 Guest 权限可在原生安装页显式开启/关闭，作用于当前本地引擎会话；不会修改 MCP 配置或授予 Core 权限。关闭窗口不会结束引擎，安装任务可以继续。
- 删除要求输入准确电脑 ID，运行中的安装任务会阻止本地 API 的并发 Guest 写操作。

## 一键准备

`server/setup.js` 仅允许固定组件：QEMU、Docker Desktop、WSL 运行组件、OpenSSH Client。计划十分钟失效，一次确认只可执行一次。界面显示具体命令和许可/管理员/重启影响，执行时不接受模型或 UI 自由传入命令。

QEMU / Docker 使用固定 WinGet 包 ID；WSL 和 OpenSSH 使用固定命令经 Windows `Start-Process -Verb RunAs` 请求 UAC。Owner 仍需亲自批准系统授权。不会自动重启、安装 WSL 发行版、接管或删除现有系统。取消只停止后续步骤，不强杀正在运行的安装器。

安装器退出 0 不等于可用：每个组件随后重新检测。Docker 已安装而服务未启动时，明确要求启动 Docker Desktop；系统要求重启或 PATH 尚未更新时显示「等待操作」。Windows 标准 QEMU/Docker/OpenSSH 目录可在当前引擎旧 PATH 下被发现，QEMU 执行也使用解析后的 SSH 工具路径。

macOS/Linux 本轮仅展示官方指引，不自动运行 sudo 或远程 shell 安装脚本。Node.js 18+ 是启动本地引擎的前提，尚未捆绑 Node 运行时。网络、管理员权限、虚拟化硬件、Windows 版本或第三方许可阻塞会如实显示，不能保证任意电脑无需人工介入。

## 系统安装任务

本地 API 立即返回任务，原生窗口定时查询；避免旧 15 秒请求超时后误判安装失败。按阶段执行创建 → 启动 → Guest 连接检查，并保留后端返回的真实环境 ID。QEMU 未等到 SSH 时显示等待初始化；guided ISO 显示等待用户安装，不伪报系统就绪。后台操作失败不自动重放，也不自动删除已创建资源。

任务进度为阶段进度，尚未提供镜像下载字节数/速率。任务状态保存在当前引擎内存；引擎崩溃后需检查 Registry 和实际后端，不应直接重试创建。Core 托管持久化任务、审批与审计仍待后续接入。

## 验证与构建

- `node test/run.mjs`：主套件 48 PASS / 0 FAIL，受管套件 14 PASS / 0 FAIL。新增覆盖计划确认/重放/非法组件、退出成功但未就绪、停止后续步骤、固定 UAC 路由、本地授权、安装并发阻断、QEMU 新 SSH 路径及 OS 创建启动验证。
- `cargo test --offline`：进度页热修后 5 PASS / 0 FAIL；`cargo build --release --offline` 成功，Rust 版本号同步为 2.0.0。
- 已在 Windows 打开本轮 debug/release 构建，用独立 `.ui-preview` 数据目录和 fake 后端检查布局。预览截图展示演示环境，不能作为真实 Guest 存在的证据。界面检查不会触发真实安装。
- 独立审查发现 SSH 提权/新 PATH、Windows 默认资源和后台安装/手动启停竞态；均已修复。真实 UAC、WinGet 安装、WSL 特性变更、镜像下载与 Guest 完整链路 NOT_RUN；未改变本机系统环境。
- 根目录 `AgentOSConsole.exe` 来自本轮 release 构建；旧二进制备份在交付目录外层 `.upstream/AgentOSConsole.exe`，旧 ZIP 保留。新 EXE 未做签名或 Defender 正式验收。

## 进度页崩溃热修

Owner 在真实点击「一键配齐」后报告原生窗口退出。排查确认 Node 引擎和原有准备任务仍在运行，QEMU 已通过检测、Docker 安装中；未重新触发安装。

无安装副作用的 egui 回归复现：进度条显式传入 `f32::INFINITY`，产生无效布局并在 debug 绘制时触发 `child_size.is_finite()` 断言。改用面板实际宽度后，同一测试通过。进一步覆盖 0 / 1/3 / 1 进度、880×600 / 1180×800 窗口和准备/安装两个完整页面，所有实际绘制几何及网格保持有限。

修复后 Release 已重新连接 Owner 原有引擎，打开真实运行中的准备任务，确认 1/3 进度页面不再退出。新增本地 `console-crash.log` 的 panic 记录。此验证只恢复/查看现有任务，未重新执行安装或改变其队列。

## 官方命令参考

- [WSL 安装与基本命令](https://learn.microsoft.com/windows/wsl/reference)
- [WinGet install](https://learn.microsoft.com/windows/package-manager/winget/install)
- [OpenSSH 安装](https://learn.microsoft.com/windows-server/administration/openssh/openssh_install_firstuse)
- [Docker Desktop Windows 安装](https://docs.docker.com/desktop/setup/install/windows-install/)
- [Microsoft WinGet QEMU 包标识](https://github.com/microsoft/winget-pkgs/tree/master/manifests/s/SoftwareFreedomConservancy/QEMU)
