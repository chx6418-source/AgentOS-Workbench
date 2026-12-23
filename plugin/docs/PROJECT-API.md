# 项目与 Agent 共用接口

AgentOS 的工具层与调用者无关。MCP客户端、原生工作台和项目后端共用 `createTools().listTools()/call()`、Guest权限、VM范围和后端实现；不需要让 Codex 中转。

## 两种调用方式

| 调用方 | 入口 | 合同 |
| --- | --- | --- |
| 任意 MCP 客户端或已有 MCP 项目服务 | `node server/index.mjs` 的 stdio | MCP `tools/list`、`tools/call` |
| Node/Python/Rust/其他本机项目后端 | `http://127.0.0.1:<port>/api/v1` | Bearer鉴权、JSON，本文的v1合同 |

v1工具清单直接来自MCP定义，包含网络/抓包、Guest命令、文件传输、桌面和资源状态等工具。清单存在不表示所有后端都支持该工具：网络抓包当前仍只支持独立Windows标准QEMU，实际调用会校验目标和返回明确错误。

本机HTTP服务仍由 `ui.mjs` 提供，可以独立启动而不打开工作台窗口。服务仅监听127.0.0.1。默认只读；需要写入或Guest管理员操作时，使用Owner已批准的 `AGENTOS_UNMANAGED_ALLOW_ROOT=1` 或 `--allow-unmanaged-root`。可设置 `AGENTOS_ALLOWED_ENV_IDS` 缩小目标范围。PCAP与二进制导出需要 `AGENTOS_TRANSFER_ROOT` 指向Owner指定的交换目录，不设置时不允许任意写宿主路径。

这里的“本机”指引擎所在操作系统的环回网络。NAT 模式下的 WSL、容器或其他电脑不共享 Windows 的127.0.0.1；请由 Windows 项目后端调用，不要为此把管理端口暴露到网卡或关闭鉴权。

## 发现与鉴权

项目后端读取 `AGENTOS_HOME/console.json`（默认用户目录 `.agentos/console.json`）：

```json
{
  "port": 12345,
  "token": "<本机随机凭据，不记录到日志>",
  "pid": 1234,
  "projectApi": {"version": 1, "basePath": "/api/v1", "authentication": "bearer"}
}
```

每次引擎启动凭据与端口可能改变。调用时只构造127.0.0.1地址，并发送 `Authorization: Bearer <token>`。v1拒绝URL中的`t`凭据及浏览器Origin，不开放CORS；网页/渲染进程应通过自己项目的可信后端调用。不要把发现文件或token传给模型、网页、Guest、日志或发布包。

`GET /api/v1/tools` 返回：

```json
{"apiVersion":1,"canManage":true,"tools":[{"name":"agentos_network_status","description":"...","inputSchema":{"type":"object"}}]}
```

`POST /api/v1/call`，`Content-Type: application/json`：

```json
{"name":"agentos_network_status","arguments":{"id":"目标VM ID"}}
```

返回原MCP工具结果并增加 `apiVersion:1`；成功时`isError`可能省略：

```json
{"apiVersion":1,"content":[{"type":"text","text":"{\"id\":\"目标VM ID\",\"mode\":\"internet\",\"verified\":true}"}]}
```

正常工具错误仍为HTTP200，`isError:true`，文本JSON含`code/error`，与MCP一致。HTTP400表示请求或工具名无效，401凭据错误，403浏览器Origin被拒绝，404路由不存在，409准备/变更操作忙，413请求超过9MiB。HTTP传输错误、500或断线不证明操作未发生。服务拒绝的错误也使用相同content/error结构。

## Node 项目

随包客户端无额外依赖，Node18+可直接导入：

```js
import {createAgentOSClient} from '/实际插件路径/client/agentos.mjs';
const agentos=createAgentOSClient(); // 默认AGENTOS_HOME；也可传{home:"..."}
const catalog=await agentos.listTools();
const state=await agentos.call('agentos_network_status',{id});
const capture=await agentos.call('agentos_capture_start',{
  id,durationSeconds:60,maxBytes:16*1024*1024
});
// 此处由项目执行已经授权的实验。
const result=await agentos.call('agentos_capture_stop',{id,captureId:capture.captureId});
const exported=await agentos.call('agentos_capture_export',{
  id,captureId:capture.captureId,hostPath:'/Owner指定交换目录/新的文件.pcap'
});
```

`callTool(name,args,options)`保留原MCP内容，适合图片等内容；`call()`解析首个JSON文本，并将工具错误转换为带code/result的 `AgentOSError`。构造时可指定 `timeoutMs`；每次调用可传第三参数 `{timeoutMs,signal}`。默认总期限900000ms，响应最大32MiB，请求最大9MiB。每次调用重新读取发现文件，**每个调用只发送一次**，不自动重试或回退。`outcomeUnknown:true`表示需查询实际状态；超时/AbortSignal只是停止等待，不代表Guest执行已取消。

现成无害示例：

```text
node examples/project-capture.mjs --id <已运行的Windows VM> --output <交换目录中新建.pcap>
```

该示例只查状态、做10秒/64KiB上限被动抓包、执行固定无害标记命令、停止、导出并核对SHA256。不启动VM、不切换网络。调用者如正在做真实恶意样本实验，应在自己的授权流程中先确认 `isolationVerified===true`。

项目也能删除旧抓包，使用同一客户端和工具合同：

```js
const removed=await agentos.call('agentos_capture_delete',{
  id, captureId: '要删除的记录ID', confirm: true
});
// {id,captureId,deleted:true,bytesDeleted: 原始PCAP字节数}
```

删除需要管理权限及明确确认，作用范围仅为该虚拟机的指定已结束抓包；旧记录、失败/中断且没有完整PCAP的记录也支持。返回成功后原始PCAP和记录均已清理，已导出的副本仍保留。采集中、进程未退出、归属不明或清理失败时返回错误。断线或超时后先查询capture_list，不自动重复删除，也不将“结果未知”视为成功。

多选批量删除使用同一个入口（`selectedCaptureIds` 为用户明确勾选的旧记录 ID）：

```js
const result=await agentos.call('agentos_capture_delete_many',{
  id:vmId,captureIds:selectedCaptureIds,confirm:true
});
console.log(result.deleted,result.skipped,result.failed,result.bytesDeleted);
for(const item of result.results){
  console.log(item.captureId,item.status,item.bytesDeleted??item.message);
}
```

同一VM每批1–100个互不重复的32位小写十六进制ID；空列表、重复、越界、无确认、多余参数均在执行前拒绝。该能力不要求使用特定Agent：MCP、项目HTTP和工作台均调用同一个实现。

返回 `{id,requested,deleted,skipped,failed,bytesDeleted,results}`，`results` 与输入顺序一致：

| status | 其余字段 | 含义 |
| --- | --- | --- |
| `deleted` | `captureId,bytesDeleted` | 本条已删除；字节数为此次实际删除的原始PCAP大小 |
| `skipped` | `captureId,code:"CAPTURE_ACTIVE",message` | 仍在采集或工作进程尚未退出；未停止或删除 |
| `failed` | `captureId,code,message` | `CAPTURE_NOT_FOUND` 或 `CAPTURE_DELETE_FAILED`；需要刷新并核对 |

批次处理完成不表示全部成功，必须检查每条结果或 `failed/skipped`。单条失败继续其余记录，批次不是原子事务；部分失败可能已删除部分文件，沿用删除恢复记录。默认客户端等待上限15分钟，不自动重试；超时/断线应先重新列出抓包核对。已导出的副本不会删除。

## Python / Rust

不依赖Node客户端也能调用。例如Python标准库：

```python
import json, os, pathlib, re, urllib.request
home = pathlib.Path(os.environ.get('AGENTOS_HOME', str(pathlib.Path.home()/'.agentos')))
d = json.loads((home/'console.json').read_text(encoding='utf-8-sig'))
assert d['projectApi'] == {'version':1,'basePath':'/api/v1','authentication':'bearer'}
assert type(d['port']) is int and 1 <= d['port'] <= 65535
assert re.fullmatch(r'[a-f0-9]{24}', d['token'])
body = json.dumps({'name':'agentos_network_status','arguments':{'id':'目标VM ID'}}).encode()
req = urllib.request.Request(f"http://127.0.0.1:{d['port']}/api/v1/call", data=body,
    headers={'Authorization':'Bearer '+d['token'],'Content-Type':'application/json'})
class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        raise RuntimeError('Redirect refused; check operation state')
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
with opener.open(req, timeout=30) as response:
    raw = response.read(32*1024*1024+1)
    if len(raw)>32*1024*1024: raise RuntimeError('Response too large')
    result = json.loads(raw)
    assert result['apiVersion'] == 1
    if result.get('isError'): raise RuntimeError(json.loads(result['content'][0]['text']))
    print(json.loads(result['content'][0]['text']))
```

Rust项目按相同方法从本机后端读取发现文件，通过HTTP库发送Bearer与JSON即可；没有专用Agent身份字段。

## CetaMesh / 逆向实验室的接入范围

项目的可信本机后端可以调用上述合同，把导出的PCAP及sha256/bytes/captureId保留到自己的证据链。桌面渲染层调用自己的后端，不持有AgentOS凭据。

本机Owner API与Core托管的 `cetamesh.agentos.managed.v1/v2` 是不同入口。正式Core流程仍应先走已有Capability Broker、Task/Attempt与审批，再由可信适配器调用获准的操作；HTTP凭据不签发Core授权，也不能接管managedOwner环境。当前交付提供通用可调用合同、客户端和实际普通项目进程验收，不代表已将该入口挂接到项目安装版或完成其病毒模块端到端认证。

## 本轮实际验证（2026-11-15）

- 从逆向实验室项目目录启动随包普通Node示例，直接调用现有Windows：无害命令返回标记；被动抓包90个Ethernet记录、65306字节；PCAP导出后重新计算SHA256一致。触及64KiB文件上限前自动结束，VM进程及NAT状态保持不变。
- PowerShell的Invoke-RestMethod也直接调用同一HTTP接口并读取实际网络状态，未使用Node客户端、MCP或模型。
- 最终Node回归250项通过，含9项API/客户端专项。异常响应不会使项目进程退出；停止请求结果不确定时示例不重复发送。
- Python代码提供标准库示例；本机没有可用Windows Python，现有NAT模式WSL Python无法连接Windows环回地址，因此Python实测标记为BLOCKED_ENV。Rust合同说明未做真实客户端执行；不计作通过。
