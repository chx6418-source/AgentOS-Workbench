# 2026-11-07 本机环境与 Ubuntu 实机验收

本记录覆盖 Owner 要求的 Docker/WSL 安装状态检查、剩余环境配置、系统安装和启动确认。使用当前 Windows 宿主和独立 AgentOS 本地引擎；Core 集成按 Owner 决定继续跳过。

## 当前可用组件

| 组件 | 实际探测 | 结果 |
| --- | --- | --- |
| Node.js | 24.19.0 | 本地引擎与镜像代理下载可用 |
| Docker Engine | 29.9.2，Docker Desktop WSL2 后端 | daemon 可连接，Ubuntu 实际运行 |
| WSL | 3.0.1.0，内核 6.18.40.1-1 | WSL2 Ubuntu 安装与执行成功 |
| QEMU | 11.1.0，x86_64 | 使用 TCG 成功启动完整 Ubuntu VM |
| OpenSSH 客户端/密钥生成 | Windows OpenSSH | QEMU 密钥生成、SSH 连接成功 |

没有执行宿主重启、全局 `wsl --shutdown` 或接管原有发行版。Docker Desktop 的 `docker-desktop` 保持原有归属。本机 WHPX 未可用，QEMU 自动回退 TCG；不为此次验收强行更改 Windows 特性。

## 实际系统结果

| 环境 | 标识 | 已完成检查 |
| --- | --- | --- |
| AgentOS Docker Ubuntu 24.04.5 | `ubuntu-24-04-c75348`；容器 `agentos-ubuntu-24-04-c75348` | 官方镜像拉取、创建、启动、root UID 0 执行、写读、停止、重启、原文件仍在 |
| AgentOS QEMU Ubuntu 24.04.5 | `qemu-ubuntu-24-04-756cc7`；SSH loopback 64752 | 官方云镜像下载校验、20 GB 磁盘、2 GB 内存、NoCloud 初始化完成、SSH、root 执行、写读、刷盘关机、重启、原文件仍在 |
| 独立 WSL Ubuntu 24.04.5 | `AgentOS-Ubuntu-Acceptance-20261107` | WSL2 安装、root 执行、写读、仅终止此发行版、再次启动、原文件仍在 |

Docker 和 QEMU 通过真实 AgentOS 工具/API 执行；WSL 通过 `wsl.exe --install Ubuntu-24.04 --name ... --location ... --no-launch --version 2 --web-download` 独立安装。当前插件尚无安全的 WSL 专属创建/迁移入口，因此该发行版不会显示为可管理的 AgentOS 资产。

Docker 标记文件 `/root/agentos-acceptance.txt` 内容为 `verified-20261107`；QEMU 同名文件内容为 `verified-qemu-20261107`；WSL `/root/agentos-acceptance/persistent-marker` 为 `verified-20261107`。所有标记均在重启后读取成功。

Docker inspect 核对：network=none、privileged=false、memory=1073741824、mounts=0。QEMU 实际参数保持 `restrict=on`、127.0.0.1 SSH 转发和零宿主目录共享。WSL 不作为恶意代码隔离边界。

Docker 镜像 `ubuntu:24.04` digest：`sha256:fe81560990fae86dc4743202b2cb4d3df98d0bcf949173cecef15ce1127ef852`。
QEMU 源为 Ubuntu 官方 `https://cloud-images.ubuntu.com/noble/current/noble-server-cloudimg-amd64.img`，下载 621284352 字节并以同目录官方 SHA256SUMS 校验。

## 实机暴露并修复的问题

- Docker 安装后引擎旧 PATH 找不到 credential helper：只为 Docker 子进程补充真实 CLI 目录。
- 镜像下载忽略代理、校验使用本地别名、完整缓存重复请求 Range：使用显式代理、源文件名和已验证缓存；localhost 保持直连。
- 旧 NoCloud ISO 虽通过原自测却无法挂载：修正 ISO9660 描述符、Rock Ridge 记录与介质大小。Windows tar、Linux 只读挂载和 QEMU cloud-init 三层验证通过。
- WSL 状态乱码与默认发行版 `*` 解析错误：UTF-16LE 解码并去除默认标记。
- QEMU 旧停止路径直接 taskkill，实测刚写入文件在重启后丢失。改为 `sync && poweroff` 并确认 QEMU 退出，复测写入→读取→正常停止→启动→读取全部成功。SSH 不可用或关机超时会报错，不自动强制断电；关机总耗时可能超过 60 秒。

## 回归与边界

`node test/run.mjs`：主套件 **55 PASS / 0 FAIL**，受管套件 **14 PASS / 0 FAIL**。新增测试先验证失败再修复；覆盖正常关机、默认发行版、真实编码、独立 ISO 读取、代理、官方校验与缓存、Docker 子进程路径。独立代码审查无 Critical/Important 遗留问题。

`console-rs` 的 `cargo test --offline`：**5 PASS / 0 FAIL**，包含两种窗口尺寸的准备页/安装页进度渲染检查。当前原生 EXE SHA-256：`53994842fbb65040ad8a8fb1abc7b227ac2ed6cb088f58928441a95f22d323ec`。

真实快照/恢复/删除、Windows Guest、纯净 Windows 安装、Core Loader/Broker/Agent 端到端调用、插件中心安装、Defender 与签名仍未验收。Linux 实机结果不等于正式发布批准。

运行数据保留在 `C:\Users\Administrator\.agentos`；WSL 磁盘位于候选目录的 `acceptance\wsl-ubuntu`。打包仅收录源码、文档与原生 EXE，不包含这些环境数据、镜像、私钥、连接 token 或日志。旧交付 ZIP 保留，新包独立命名。
