// AgentOS 插件 —— 默认运行时行为（分离式 QEMU 启动器）。
// 单独成模块：index.mjs 与 cli.mjs 共用；测试整体替换。
import { spawn } from 'node:child_process';
import fs from 'node:fs';

export function defaultSpawnDetached(argv, { cwd, stderrFile, visible = false, env } = {}) {
  let descriptor;
  try {
    if (stderrFile) descriptor = fs.openSync(stderrFile, 'a', 0o600);
    const child = spawn(argv[0], argv.slice(1), {
      stdio: descriptor === undefined ? 'ignore' : ['ignore', 'ignore', descriptor],
      detached: true,
      windowsHide: !visible,
      shell: false,
      cwd,
      env
    });
    child.unref();
    return child;
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
}
