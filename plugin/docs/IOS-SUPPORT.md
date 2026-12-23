# iOS Simulator 接入

当前实现的是 **Windows 通过 SSH 接入真实 Mac 上的 iOS Simulator**。没有配置 Mac 时，接口返回 `available: false`，原因为“需要Mac、Xcode、已安装iOS运行时及SSH连接”。Windows 本机不会下载、安装或启动 iOS 系统。当前环境没有 Mac，因此没有完成真实 Mac、Xcode 或 Simulator 验证。

Apple 将 `simctl` 随完整 Xcode 提供；单独安装 Command Line Tools 不能代替完整 Xcode。Mac 还需要安装 iOS Simulator runtime，完成 Xcode 初次启动组件配置，并提供 `/usr/bin/python3`。参考 [Apple Xcode 命令行工具说明](https://developer.apple.com/documentation/xcode/xcode-command-line-tool-reference) 和 [Apple 安装额外 Xcode 组件说明](https://developer.apple.com/documentation/xcode/downloading-and-installing-additional-xcode-components)。

Mac 的指定用户需要启用 Remote Login，并预先配置 SSH 公钥认证。Apple 的操作入口见 [允许远程电脑访问 Mac](https://support.apple.com/guide/mac-help/mchlp1066/mac)。本插件不会修改 Mac 登录设置、安装 Xcode、下载运行时或授予远程登录权限。

## Owner 配置

只有本机已经认证的 Owner 管理界面可以保存连接；不要把保存配置的方法注册为模型可调用的 MCP 工具。`createIosConnectionService({ registry, canManage })` 的 `canManage()` 必须返回严格的 `true`，默认拒绝保存。

```js
const iosConnection = createIosConnectionService({
  registry,
  canManage: () => authenticatedOwnerCanManage()
});
await iosConnection.save({
  mode: 'ssh',
  host: 'mac.example',
  user: 'owner',
  port: 22,
  privateKeyPath: 'C:\\Users\\Owner\\.ssh\\id_ed25519',
  knownHostsPath: 'C:\\Users\\Owner\\.ssh\\known_hosts'
});
```

这两个路径都指向 **Windows 上已经存在的文件**，不是 Mac 上的文件。只接受私钥文件路径，不接受密码、私钥正文、任意 SSH 参数或命令。路径不能含控制字符、双引号、`$`、`%`，防止 OpenSSH 的文件路径展开改变所选文件。

先由 Owner 在独立可信渠道核对 Mac 的 SSH 主机密钥指纹，再将正确主机密钥保存到所选 `known_hosts`。未知主机或密钥变化会连接失败。实现始终使用 `StrictHostKeyChecking=yes`、`BatchMode=yes`、`IdentitiesOnly=yes`，关闭密码/键盘交互认证、SSH agent、代理命令、跳板连接、转发和本地命令，并忽略用户 SSH 配置。不会使用 `accept-new`、关闭主机密钥检查或自动接收未知主机。

配置存储在 `registry.home/ios-connection.json`，只存连接参数与文件路径；不会读取或存储私钥正文。公开的 `status()` 返回 `configured`、主机、用户、端口、连接 ID、`hasPrivateKey`，不返回认证文件路径。内部 `load()` 含文件路径，仅供后端，不应直接作为 API 响应。

保存完全相同的设置会保留连接 ID。改变主机、用户名、端口或认证文件路径会建立新连接身份，旧模拟器的归属验证会拒绝生命周期操作；修改所选 `known_hosts` 内容也会改变连接指纹。因此请先清理该连接下由插件创建的模拟器，再更换连接或信任文件。配置损坏时读取会明确报错；Owner 可重新保存有效配置。

## 操作和边界

`createIosBackend({ registry, platform, runImpl, runOkImpl, whichImpl, connectionService })` 提供以下方法：

| 方法 | 行为 |
| --- | --- |
| `listDevices()` | 调用远端 `xcrun simctl list --json`，返回可用 iOS runtimes、iPhone/iPad/iPod touch device types 和 iOS devices；其他平台运行时不会作为 iOS 可选项 |
| `prepare(env, { runtimeId, deviceTypeId })` | 对已登记且尚未绑定的 `backend: 'ios'` 环境调用 `simctl create`，创建独立命名模拟器，立即保存归属字段，并返回注册表补充字段 |
| `start(env)` | 启动已归属模拟器，并等待 `bootstatus -b` |
| `stop(env)` | 关闭已归属模拟器，已经关闭时不重复 shutdown |
| `status(env)` / `isRunning(env)` | 返回远端实际启动状态；未知状态返回 `transitioning`，连接错误不会被当作 stopped |
| `delete(env)` | 仅删除该环境通过 `simctl create` 创建并登记的模拟器 |
| `installApp(env, { appPath })` | 安装远端 Mac 上已存在、为 Simulator 编译的绝对 `.app` 路径；不接受 Windows 文件路径、`.ipa` 或路径穿越 |
| `screenshot(env)` | 返回 `{ mimeType: 'image/png', data: base64, bytes }`；仅接受已启动模拟器的 PNG，最大 300 KiB；超限明确失败 |

`prepare` 返回的 `ios` 字段包含 `udid`、独立随机 `name`、runtime/type、连接 ID、连接指纹和创建来源。每次生命周期操作都会重新读取受信任注册表，对比当前连接以及输入环境的归属字段，再核对远端实际 UDID、名称和 iOS 运行时。远端固定程序也会在操作前再次检查 UDID 和名称。只传入 UDID、伪造环境对象、匹配用户已有设备名称都不能接管模拟器。

原始 SSH stderr、远端异常、认证文件路径和截图数据不会进入错误消息。截图数据仅作为明确截图请求的结果交给调用方；调用方应直接渲染图片，避免将 base64 写入操作日志或审计记录。当前截图传输上限是为适配现有有界进程输出；大截图需要后续独立的流式传输实现。

iOS Simulator 不是完整的独立宿主沙箱。通用 `exec`、`readFile`、`writeFile`、`listFiles`、`snapshot`、`restore`、`listSnapshots` 全部明确抛出 `IOS_UNSUPPORTED`。不会通过 `simctl spawn sh`、SSH 任意命令、宿主文件访问或快照模拟这些能力。当前不提供触摸、输入、实时画面、真实 iPhone 接入或 Windows 本地 iOS 虚拟机。

## 验证

运行 `node test/ios.mjs` 可单独执行离线测试；聚合器可导入 `runIosTests(test)`。测试只使用临时文件、内存注册表和注入的进程执行替身，不建立网络连接，不执行本机/远端 `simctl`，也不会创建或删除真实模拟器。

接入真实 Mac 后，还需完成一次 Owner 手动验收：核对并保存 host key；列出实际 runtimes/types；创建独立模拟器；启动并读取真实状态；安装测试 `.app`；获取截图；关闭并删除该模拟器；确认 Mac 上既有用户模拟器保留。离线测试通过不等于这些真实环境操作已经验证。
