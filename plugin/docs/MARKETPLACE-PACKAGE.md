# 插件市场上传包

上传 `dist` 中带 `marketplace` 字样的新 ZIP。包根目录直接包含 `cetamesh.plugin.json`、`package.json`、`server/` 和 `AgentOSConsole.exe`，没有外层文件夹。旧的候选 ZIP 保留用于历史验收，不用于新版市场上传。

后台元数据必须与包内清单完全一致：

| 字段 | 值 |
| --- | --- |
| 插件标识 | `agentos` |
| 名称 | `AgentOS` |
| 版本 | `2.0.0` |
| 兼容范围 | `>=0.1.0` |
| 权限 | `network`, `filesystem.read`, `filesystem.write`, `shell`, `tasks` |
| MCP 入口 | `server/index.mjs`，使用 Node.js 启动 |

`cetamesh.plugin.json` 是分发元数据，不授予运行时权限。`agentos.system.json` 继续描述尚需 Core Loader 与 Broker 的原生 System Host 接入，保持 `proposal-requires-host-loader` 状态。市场元数据通过不等于原生集成已验收；独立 MCP 仍默认只读，写入与 Guest 管理须所有者另行授权。

本包包含原生工作台、查看器和签名显示驱动。开发者提交通道的 native/system executable 规则可能拒绝此类文件；这份包针对截图中的管理员版本上传流程，发布仍由管理员审核决定。

生成新包（不会覆盖既有包）：

```text
node scripts/package.mjs --output ../dist/agentos-2.0.0-marketplace-auto-control-resources-20261115.zip
```

校验：`node test/package.mjs` 检查根目录清单、入口、内部合同、文件清单与逐文件 SHA-256。交付前另使用网站的 `inspectZip`、`validateManifest` 和 `compareManifestWithForm` 进行本地只读检查；不向网站上传，不发布。
