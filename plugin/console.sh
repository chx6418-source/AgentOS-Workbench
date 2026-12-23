#!/usr/bin/env sh
# AgentOS 原生控制台启动器（macOS/Linux）：原生窗口（非网页）。
cd "$(dirname "$0")" || exit 1
for candidate in AgentOSConsole console-rs/target/release/AgentOSConsole; do
  if [ -x "$candidate" ]; then
    exec "./$candidate"
  fi
done
echo "未找到 AgentOSConsole 可执行文件。首次使用请先编译："
echo "  cd console-rs && cargo build --release"
echo "没有原生窗口时也可用 CLI 管理：node cli.mjs doctor"
exit 1
