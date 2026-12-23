@echo off
rem AgentOS 原生控制台启动器（Windows）：双击即开原生窗口（非网页）。
rem exe 会自动连接/拉起本地 Node 引擎（需要 Node.js 18+ 在 PATH）。
cd /d "%~dp0"
if exist "AgentOSConsole.exe" (
  start "" "AgentOSConsole.exe"
  exit /b 0
)
if exist "console-rs\target\release\AgentOSConsole.exe" (
  start "" "console-rs\target\release\AgentOSConsole.exe"
  exit /b 0
)
echo 未找到 AgentOSConsole.exe。首次使用请先编译：
echo   cd console-rs ^&^& cargo build --release
echo 然后把 console-rs\target\release\AgentOSConsole.exe 复制到本目录（或直接运行 target 里的）。
echo 没有原生窗口时也可用 CLI 管理：node cli.mjs doctor
pause
