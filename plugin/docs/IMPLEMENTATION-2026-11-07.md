# AgentOS System Host 候选包实施记录

日期：2026-11-07（北京时间）。输入设计：Owner 提供的 `2026-11-03-agentos-system-host-design.md`。

## 本轮范围

Owner 要求实施，随后明确“先跳过”Desktop Core 集成。本轮在独立候选插件包内实施，未修改其他 Core checkout。当前目录为解压源码，无 Git 元数据，未创建提交或合并。

## 实现与回归

1. `contracts/agentos-managed-v1.json` 为每项能力定义关闭未知字段的输入结构：校验类型、必填值、镜像/目录 ID、快照标签、正整数内存/磁盘/时限和 SSH 端口。受管文件能力只接受 Linux Guest 绝对路径，拒绝 Windows/UNC 路径、父级跳转、控制字符和反斜杠。Windows guided Guest 仍为实验功能。
2. `server/managed/schema.mjs` 直接读取该合同校验请求及签名配额，不引入 npm 依赖。它只解释本合同使用的 JSON Schema 关键字，不是通用 JSON Schema 引擎。未知签名配额字段、字符串数字、负数和越界值均拒绝；请求中的 limits 不能扩大签名 grant 的权限。
3. Dispatcher 在二次授权时固定原 Task/Workspace/Scope；非法输入在记录操作及调用后端之前拒绝。后端缺失映射为稳定的 `PREREQUISITE_MISSING`。最终 JSON 输出在转义后仍遵守批准的 UTF-8 字节上限。
4. Docker/WSL/QEMU 的文件读写和列表把 POSIX Guest 文件名按字面引用，避免双引号中的 shell 替换。此修复保护文件能力边界，Guest root exec 能力本身仍可按授权执行命令。
5. QEMU 创建/恢复内部快照在调用 qemu-img 前检查 Guest 已停机；探测失败按状态未知拒绝操作。显式 `waitMs: 0` 保持不等待，不回退为十分钟等待。该检查不替代跨进程资源锁或真实 Guest 生命周期验收。
6. Windows 源码打包使用内置 tar.exe；其它平台保持 zip/unzip。包测试解包核对成员哈希，禁止运行数据和镜像入包，保留上游预编译控制台 EXE 但不运行。

## 验收证据

- 改动前：主套件 36 PASS / 0 FAIL；受管套件 9 PASS / 0 FAIL。
- 已观察新增回归失败：输入类型/签名配额、转义输出上限、二次授权范围、后端错误映射；QEMU 运行中快照；Guest 文件名替换；Windows 缺少 zip 导致包测试失败。
- 修复后 `node test/run.mjs`：主套件 39 PASS / 0 FAIL；其导入的受管套件 14 PASS / 0 FAIL。
- `node test/package.mjs`：描述符、ZIP 内容、外部 SHA-256 与包内逐成员 SHA-256 检查。
- 子进程测试在受限沙箱内返回 EPERM，获准在沙箱外执行后通过；真实 Node stdio 握手与 fake 后端测试不等于真实 Guest 验收。
- 独立代码审查提出 QEMU 未知状态、零等待语义、根目录父级跳转及原型同名未知字段问题；均增加失败回归后修复，并通过完整套件。审查未运行真实后端。

## 待后续集成与验收

- Core Loader、锁定包路径/版本/指纹、Broker/Task/Attempt/Approval/Event Journal、Plugin Center 和 Workspace UI：本轮 Owner 跳过。
- Core 签名协议当前校验内存、磁盘、执行超时和输出预算字段；Docker 尚未强制执行可写层磁盘配额。CPU/环境总时长/下载镜像摘要审批仍需完整 Profile 合同和后端执行策略，不能宣称已实现设计的全部配额。文件等后端操作的固定超时也尚未统一受 Core 执行预算控制。
- 当前 env.status 来源仍为 Registry；真实后端就绪、QEMU 进程归属与 SSH Guest 身份、崩溃后资源对账和取消终止实际进程，需要后续强化与实机验证。
- 当前 Docker/QEMU 创建失败仍需人工检查是否留下资源；不能把错误结果视作已清理。操作 Journal 阻止重复 Operation ID，但不替代资源对账。
- Windows Docker/WSL/QEMU 真机、Guest 全链、Rust GUI/二进制一致性/Defender/签名：NOT_RUN。未安装后端、下载镜像、更改系统设置、运行 EXE 或删除既有环境。

因此仍保持候选提案状态；本次源码包不是已完成 Core 接入或正式发行的 System Host 安装包。
