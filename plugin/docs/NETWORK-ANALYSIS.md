# 网络隔离与 PCAP

2026-11-15 本地候选功能。当前覆盖独立模式的 Windows 标准 QEMU（专属 WSL 主机）；Linux 原生 QEMU、Docker、WSL、Android/iOS 及 Core 托管模式没有本接口的隔离与抓包验收，调用时明确拒绝。容器与普通 WSL 不作为未知病毒样本的安全边界。

## 工作台

在“我的电脑 → 详情 → 网络与数据包”查看：

- **实际网络**来自当前 QEMU 进程、`info network` 和 `info usernet`，并非仅看注册表。只有运行中、唯一标准网卡、固定本机 SSH 转发、`restrict=on` 且明确 `ipv6=off` 才标记“隔离 · 已核验”。未知、停止、过期结果不代表隔离。
- **启动配置**只表示下次启动使用的模式。先正常关闭 Guest，再设置隔离或 NAT，启动后重新核验。界面不会强制重启或中断已有测试。
- **抓包**默认60秒、16MiB，可以设置5–900秒、64KiB–128MiB。到时或写入下一完整记录会超过总上限时自动停止；PCAP 全局头和每条记录都计入大小。关闭客户端不会取消这两个上限。
- 结束后查看数据包数、字节数、原因与 SHA256，通过“打开 PCAP 文件夹”取文件。可用 Wireshark 或实验室已有 PCAP 分析器打开；此版本不包含协议分析器或解密功能。
- 勾选多条旧记录（或点“全选已结束”），点击“批量删除”，核对所选数量和 ID 后确认。每批最多100条；已完成、失败和中断记录均支持，未采集出PCAP也可清理。正在采集的不可勾选，服务端也会自动跳过且不停止。结果显示已删除、跳过、失败及原因。仍可使用逐条删除；删除后列表自动刷新，已导出的副本保留，无需重启虚拟机。
- 删除过程中如果进程退出，已确认的删除记录会保留，列表显示中断状态，可再次确认删除以完成清理；不会自动重试或影响其他抓包。

采集使用单台 VM 的 QEMU `filter-mirror`，在 Guest 外记录 Ethernet 收发包，因此 Guest 防火墙/恶意进程不能通过停止 Guest 抓包软件来阻止这一通道。它也会记录隔离规则丢弃前的发送尝试，包括 DNS 请求。PCAP 中出现目的地址或请求，不代表连接已建立。镜像传输可能短暂增加网络延迟；当前实现不承诺无损高速抓包或零性能影响。

隔离模式保留本机主动发起的 SSH 管理通道和独立桌面通道，禁止 Guest 经 user 网络访问外部/Host 可达服务。该核验是网络配置证据，不是虚拟化逃逸防护或对未知恶意样本的全面安全认证。NAT 允许访问宿主可达网络，不能当作恶意代码隔离。这里不会提供自动外网回退、共享宿主目录、透明代理或伪装互联网；需要模拟 DNS/HTTP 的离线服务实验网应作为另一个明确的实验配置实现。

## MCP 接口（所有授权 agent 相同）

项目程序也可通过版本化本机HTTP调用完全相同的工具与参数，无需Agent中转。见[项目API与Node/Python示例](PROJECT-API.md)。

| 工具 | 参数 | 行为 |
| --- | --- | --- |
| `agentos_network_status` | `id` | 配置、实际模式、verified、isolationVerified、原因 |
| `agentos_network_set` | `id, mode, confirm:true` | 停止状态下保存 isolated/internet；不重启 |
| `agentos_capture_start` | `id, durationSeconds?, maxBytes?` | 返回随机 captureId 与采集状态 |
| `agentos_capture_stop` | `id, captureId` | 结束指定采集，保留文件 |
| `agentos_capture_list` | `id` | 本 VM 采集记录与完成后的完整性信息 |
| `agentos_capture_export` | `id, captureId, hostPath` | 已结束的有效 PCAP 导出到 AGENTOS_TRANSFER_ROOT 内的新 .pcap 文件 |
| `agentos_capture_delete` | `id, captureId, confirm:true` | 永久删除本VM一条已结束的抓包及原始PCAP；兼容旧记录，保留导出副本 |
| `agentos_capture_delete_many` | `id, captureIds, confirm:true` | 1–100个唯一ID；逐条删除旧抓包，正在采集的自动跳过；返回汇总和每条结果 |

状态和列表不返回数据包正文；开始/停止/导出/删除/切换要求已有高权限 opt-in，所有工具受已有 allowed-env 范围约束。删除必须提供confirm:true，只接受明确的captureId或captureIds列表，不接受宿主路径、通配符或all参数。批量删除先校验所有参数，再逐条核验归属和运行状态；部分失败不回滚已成功删除的记录，超时或断线后先查询列表，不能自动重试。调用方不能指定宿主网卡、QMP 地址、采集源路径或额外转发。新建 Windows 默认为离线，旧机器网络不自动改变。

例：先查询 `agentos_network_status {"id":"目标ID"}`，确认所需模式，再 `agentos_capture_start {"id":"目标ID","durationSeconds":60,"maxBytes":16777216}`，执行已授权的实验，停止/查询后用 captureId 导出。长时间运行前应准备自己的快照与实验恢复流程；此功能不会自动创建或恢复快照。

## 本轮证据与边界

- Node 完整回归、Python worker/状态解析与 Rust 工作台检查各自记录；最终数量以交付验收报告为准。
- 独立无系统盘 QEMU + 合成 Ethernet：NAT 下受控 TCP/UDP 服务可达、DNS 有回复；相同隔离配置下被阻断，但请求仍出现在 PCAP。收发记录解析与 SHA256 一致，结束后 QMP 过滤器/字符设备被清理且 QEMU 继续运行。
- 真实 detached worker 在客户端进程退出后，空闲5秒自动结束；64KiB 限额测试在64704字节结束，未写入不完整记录。额外运行时 hostfwd 会令状态核验失败，移除后恢复。
- 当前无害测试 Windows 经实际 Codex app-server MCP 完成开始抓包、SSH 命令、停止、导出及读回。初验62包/10826字节；原生问题修复后的复验97包/21174字节，并核验采集中实际网络仍正确。原 NAT 与进程保持；这项证明是实际 Windows 抓包链路，不是当前 Windows 已切为隔离的证明。
- 工作台实际点击开始、手动停止及60秒自动结束均已验证。并发刷新仅在获取 VM 锁时短暂等待；只认可经进程、元数据、socket 与 QMP 共同核验的自身被动镜像，未知过滤器仍拒绝核验。
- 本轮没有运行真实病毒样本、完整重新安装 Windows、Guest 内隔离后重新启动验收，也没有对高吞吐、长期采集、逃逸防护或实验室尚在开发的病毒模块做端到端认证。

技术依据：[QEMU 网络参数](https://www.qemu.org/docs/master/system/invocation.html)、[QMP netfilter API](https://www.qemu.org/docs/master/interop/qemu-qmp-ref.html)、[libslirp 实际连接表](https://github.com/qemu/libslirp/blob/master/src/misc.c)。本机实际验证的专属运行时为 QEMU 8.2.2。
