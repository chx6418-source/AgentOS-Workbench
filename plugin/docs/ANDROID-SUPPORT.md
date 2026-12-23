# Android Emulator 支持

Android 后端使用官方 Android SDK 的 Emulator、AVD Manager 和 ADB 创建独立 Android 虚拟设备。它与 Windows / Linux 的 QEMU 后端并存。安装了 AgentOS 插件并不等于已经安装 Android SDK 或 System Image；缺少前置条件时会返回明确错误，不会假报 Android 可用。

本次适配器验证使用临时文件和模拟的 SDK 子进程，不启动真实 Emulator，不下载 SDK、不修改系统虚拟化功能，也没有完成真实 Android 开机验收。实际设备能否启动仍取决于宿主、SDK 版本、镜像和加速条件。

## 前置条件与安装

安装官方 Android SDK Command-Line Tools、Platform-Tools、Emulator 以及一个所选 System Image。SDK 路径优先读取 `ANDROID_SDK_ROOT`，其次读取 `ANDROID_HOME`。Windows 默认检查 `%LOCALAPPDATA%\Android\Sdk`；Linux 检查 `~/Android/Sdk` 和 `~/Android/sdk`；macOS 检查 `~/Library/Android/sdk`。也可从 PATH 上的 `adb` 位置推导 SDK 根目录。[官方 SDK 下载与安装](https://developer.android.com/studio)、[SDK 环境变量](https://developer.android.com/tools/variables)。

推荐在 Android Studio 的 SDK Manager 中明确选择和安装所需组件。Command-Line Tools 还需要兼容的 JDK；Windows 可以设置 `JAVA_HOME`，或把 `java.exe` 加入 PATH。

包 ID 示例：

```text
system-images;android-35;google_apis;x86_64
```

这是具体可选择的镜像示例，不表示当前宿主已经下载该包或通过启动验证。Intel / AMD 宿主通常选择 x86_64，Apple Silicon 通常选择 arm64-v8a；镜像需符合所用宿主与 Emulator 的要求。[官方加速与镜像架构说明](https://developer.android.com/studio/run/emulator-acceleration)。

`prepare()` 仅使用已安装、同时存在 `package.xml` 和 `system.img` 的镜像创建 AVD。缺少所选包时返回 `ANDROID_SYSTEM_IMAGE_MISSING`，并且不会自动下载。AVD 默认设备定义为 `pixel_6`；可以传入已安装 SDK 支持的其它 `deviceType`。[官方 avdmanager 参数](https://developer.android.com/tools/avdmanager)。

可选的 `createAndroidSetupService().prepareRuntime({ systemImage, acceptLicenses })` 提供明确授权后的安装入口：

- `acceptLicenses` 必须严格为 `true`，否则拒绝执行安装。
- 仅请求固定的 `platform-tools`、`emulator` 和指定的 System Image 包。
- 仅在这一次包安装过程中提供许可同意输入；不会执行全局 `sdkmanager --licenses`，也不接受无关包的许可。
- 不下载 Command-Line Tools 引导包，不自动安装 JDK、系统驱动或宿主虚拟化功能。
- 安装命令成功后重新探测本地工具与镜像，返回真实的 `ready` 值。下载或安装失败不会返回成功就绪。

这个安装入口会下载较大的官方组件，调用方必须先取得 Owner 对包安装及许可的明确授权。适配器的创建、状态探测和 AVD 创建均不会触发它。[官方 sdkmanager 安装与许可流程](https://developer.android.com/tools/sdkmanager)。

Windows SDK 中 `sdkmanager.bat` / `avdmanager.bat` 是批处理入口。适配器直接使用 JDK 执行该 SDK 随附的 Java classpath / main class，避免经宿主 shell 拼接命令。因此需要完整的 Command-Line Tools 目录（包含 `lib/*-classpath.jar`），不能只复制单个 `.bat` 文件。

## 启动与加速

启动默认显示 Android Emulator 图形窗口，使用 SwiftShader 软件 GPU、不加载或保存自动快照、不启用音频。适配器先执行 `emulator -accel-check`；硬件加速可用时使用 `-accel auto`。探测失败时使用 `-accel off`；硬件模式在短暂启动观察期内退出时，最多再以软件模式尝试一次。自动测试或无图形宿主可在构造时明确传入 `showWindow: false`，启用无窗口模式。[官方 GPU 模式](https://developer.android.com/studio/run/emulator-acceleration)。

当前官方文档要求软件 CPU 仿真同时设置 `ANDROID_I_WANT_MY_TCG=yes`。适配器只在软件回退的子进程中设置它。官方将此模式描述为不受支持且非常缓慢，因此软件回退代表启动尝试，不能保证所有 SDK / 镜像能够成功开机。硬件加速条件不满足时不会替用户安装驱动或开启 Windows 功能。[官方 Emulator 命令行的 `-accel` 说明](https://developer.android.com/studio/run/emulator-commandline)。

`start({ waitMs: 0 })` 的 `status: running` 表示 Emulator 子进程通过初始启动观察期；它不表示 Android 已开机。传入正数 `waitMs` 时，会核实 AVD 名称并读取 `sys.boot_completed`。只有返回 `adbReady: true` 才表示该轮观察中 Android 已完成启动。超时会保留真实运行进程及日志，并返回就绪说明。ADB 尚未连通、但 Emulator PID 仍活跃时，状态为 `OUTCOME_UNKNOWN`，禁止重复启动或删除正在使用的磁盘。

## 归属与设备操作

每个环境使用固定名称 `agentos-${id}`。有安装目录时，文件位于 `<storageDir>/android/`；否则位于 `<registry.home>/android/<id>/`：

```text
.agentos-android.json       私有归属记录
avd/agentos-<id>.ini        私有 AVD 索引
device.avd/                此环境的 AVD 数据
emulator.log               Emulator stderr
```

AVD Manager 和 Emulator 都获得单独的 `ANDROID_AVD_HOME`、`ANDROID_USER_HOME` 和 `ANDROID_EMULATOR_HOME`。不读取或删除用户的默认 `~/.android/avd` 设备。创建时不使用 `--force`，不覆盖已有目录或 AVD。

Console 使用空闲的偶数本地端口（5554..5584），ADB serial 固定绑定为 `emulator-<consolePort>`，并写入归属记录。每次执行 Guest 命令或停止前，先校验私有目录、marker、索引路径，再通过对应 serial 查询 `emu avd name`。名称不匹配、设备 offline 或无法确认归属时均拒绝产生副作用。ADB 始终指定本地服务器及设备 serial；只读设备清单用于确认某个 serial 是否仍存在，不向其它设备发命令。[官方 ADB 的 serial、console / ADB 端口说明](https://developer.android.com/tools/adb)。

停止通过所属设备的 `adb ... emu kill` 完成，并等待退出确认。不调用全局 `adb kill-server`，不基于 PID 强制结束宿主进程。删除只处理 marker 验证过的 AVD 目录、该设备的私有索引与日志；符号链接或路径不匹配时拒绝删除，父目录中的用户文件保留。

不添加宿主目录挂载，不配置 Guest 到宿主的显式端口转发或公开控制端口。Android Emulator 自带网络仍支持 Guest 访问互联网和宿主，因此这个后端**不提供网络隔离承诺**；如需限制出站或宿主访问，应由宿主网络策略另行控制。[官方 Emulator 网络能力](https://developer.android.com/studio/run/emulator-networking)。

`exec` 是 Android Guest 的 shell 命令，不是宿主 PowerShell / Bash。路径使用 POSIX 单引号转义，文件写入内容通过 stdin 输入。默认能力是 Android `shell` 用户，通常可读写 `/data/local/tmp`；不承诺 root，不调用 `adb root`，不关闭 SELinux，不启用可写 system。文本读取受共享进程输出上限约束，当前文件接口不作为大型二进制文件传输 API。

## APK 安装与屏幕截图

`installApp(environment, { appPath })` 仅接受已经存在、可读取的宿主本地 `.apk` 文件绝对路径。相对路径、网络共享路径、目录或其它扩展名被拒绝。核实设备归属后，适配器向单个所属 serial 执行 `adb install -r <appPath>`，允许替换该 Guest 内的已有同签名应用。APK 不兼容、签名冲突或安装失败时返回 `APP_INSTALL_FAILED`；不修改其它设备。这个入口应由宿主工具层的 Owner 授权策略控制。[官方 ADB 应用安装](https://developer.android.com/tools/adb)。

`screenshot(environment)` 核实设备归属后，通过单个 serial 的 `adb exec-out screencap -p` 读取原始 PNG。子进程以 base64 编码交付输出，避免把 PNG 当 UTF-8 文本转换。返回值为 `{ mimeType: 'image/png', data, bytes }`，其中 `data` 是不含 data-URL 前缀的 base64 字符串，`bytes` 是解码后的大小。适配器检查 PNG 签名，并将单张返回限制为 300 KiB；超过上限或无效输出会明确失败，不返回不完整图像，不记录图像字节。高分辨率或复杂画面的截图可能超过上限。[官方原始 PNG 截图方式](https://developer.android.com/tools/adb#screencap)。

## 适配器 API 与集成

```js
import {
  createAndroidBackend,
  detectAndroidBackend,
  createAndroidSetupService
} from '../server/backends/android.js';

const backend = createAndroidBackend({ registry, spawnDetached });
const probe = await detectAndroidBackend();
// 仅已安装镜像，不下载。
const artifacts = await backend.prepare(environment, {
  systemImage: 'system-images;android-35;google_apis;x86_64',
  deviceType: 'pixel_6'
});
Object.assign(environment, artifacts);
const started = await backend.start(environment, { waitMs: 120_000 });
// 调用方须持久化 started 的 pid、consolePort、androidSerial 等返回值。
```

`spawnDetached(argv, options)` 必须把 `options.env` 传递给 `child_process.spawn`；否则 Emulator 不能使用私有 AVD 路径或软件仿真开关。保持 `shell: false`，并尊重窗口默认值 `options.visible: true`。其余接口为 `artifactPaths`、`isRunning`、`stop`、`exec`、`installApp`、`screenshot`、`readFile`、`writeFile`、`listFiles`、`readBootLog`、`delete`。目前不提供 snapshot / restore / attach / guest root 能力。

稳定错误码包括 `ANDROID_SDK_MISSING`、`ANDROID_TOOLS_MISSING`、`ANDROID_JAVA_MISSING`、`ANDROID_SYSTEM_IMAGE_MISSING`、`ANDROID_LICENSE_ACCEPTANCE_REQUIRED`、`ANDROID_START_FAILED`、`ANDROID_PORT_UNAVAILABLE`、`ENV_NOT_OWNED` 和 `OUTCOME_UNKNOWN`。不要将前置条件缺失或状态不明转换为成功。

独立运行纯适配器测试：

```text
node test/android.mjs
```

主测试程序可以导入 `runAndroidTests(test)`，复用自己的异步测试记录器。所有 Android 测试仅在带特定前缀的系统临时目录中写入夹具，并在模拟的 SDK 进程边界验证命令、归属、输出和错误；不会启动真实设备。
