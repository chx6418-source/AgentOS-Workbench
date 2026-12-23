// AgentOS 原生控制台 —— 引擎发现与本地 API 客户端。
//
// 架构对齐 CetaMesh Desktop：原生壳（本 crate）+ Node 内核（插件 ui.mjs）。
// 发现协议：<数据目录>/console.json = { port, token, pid, startedAt }，
// 由 ui-server.js 在 listen() 时原子写入。引擎不在时本 crate 负责拉起。
use std::io::Write as _;
use std::os::windows::process::CommandExt as _;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::Duration;

#[derive(Clone)]
pub struct Engine {
    pub port: u16,
    pub token: String,
}

fn quick_agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout(Duration::from_millis(1500))
        .build()
}

fn api_agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(15))
        .build()
}

/// 数据目录：与 server/registry.js 的 resolveDataHome 同规则。
pub fn data_home() -> PathBuf {
    if let Ok(home) = std::env::var("AGENTOS_HOME") {
        if !home.trim().is_empty() {
            return PathBuf::from(home);
        }
    }
    let base = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .unwrap_or_default();
    PathBuf::from(base).join(".agentos")
}

pub fn console_file() -> PathBuf {
    data_home().join("console.json")
}

/** 读取发现文件。 */
pub fn read_console() -> Option<Engine> {
    let text = std::fs::read_to_string(console_file()).ok()?;
    let value: serde_json::Value = serde_json::from_str(&text).ok()?;
    Some(Engine {
        port: value.get("port")?.as_u64()? as u16,
        token: value.get("token")?.as_str()?.to_string(),
    })
}

/** 引擎探活（短超时）。 */
pub fn ping(engine: &Engine) -> bool {
    let url = format!(
        "http://127.0.0.1:{}/api/overview?t={}",
        engine.port, engine.token
    );
    matches!(quick_agent().get(&url).call(), Ok(_))
}

/** 拉起 Node 引擎（沿 exe 祖先目录逐级查找 ui.mjs——兼容插件根/源码构建布局）。 */
pub fn start_engine() -> Result<(), String> {
    let exe_path = std::env::current_exe().map_err(|error| format!("定位自身失败：{error}"))?;
    let mut ui_mjs: Option<PathBuf> = None;
    let mut dir = exe_path
        .parent()
        .map(|p| p.to_path_buf())
        .ok_or("exe 路径异常")?;
    for _ in 0..8 {
        let candidate = dir.join("ui.mjs");
        if candidate.exists() {
            ui_mjs = Some(candidate);
            break;
        }
        match dir.parent() {
            Some(parent) => dir = parent.to_path_buf(),
            None => break,
        }
    }
    let Some(ui_mjs) = ui_mjs else {
        return Err("找不到 ui.mjs：请把 AgentOSConsole 放在插件目录内".into());
    };
    std::fs::create_dir_all(data_home()).map_err(|error| format!("创建数据目录失败：{error}"))?;
    // 引擎日志尽力而为：受限环境（企业策略/沙箱）下打不开也不能阻塞启动
    let log_path = data_home().join("engine.log");
    let log_result = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_path);
    let (stdout_sink, stderr_sink) = match &log_result {
        Ok(log) => {
            let err = log
                .try_clone()
                .map_err(|error| format!("克隆日志句柄失败：{error}"))?;
            (
                Stdio::from(log.try_clone().expect("日志句柄可克隆")),
                Stdio::from(err),
            )
        }
        Err(_) => (Stdio::null(), Stdio::null()),
    };
    // 经 cmd 中转解析 PATH（GUI 进程下直接 CreateProcess("node") 在部分环境会 os error 5）；
    // CREATE_NO_WINDOW 防止控制台闪窗。
    let mut command = Command::new("cmd");
    command
        .args(["/d", "/s", "/c", "node", &ui_mjs.to_string_lossy()])
        .current_dir(ui_mjs.parent().expect("ui.mjs 必有父目录"))
        .stdout(stdout_sink)
        .stderr(stderr_sink);
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    command
        .spawn()
        .map_err(|error| format!("启动 node 失败（需要 Node.js 18+ 在 PATH 中）：{error}"))?;
    if let Ok(mut log) = log_result {
        let _ = writeln!(
            log,
            "[{}] 原生控制台拉起引擎：node {}",
            chrono_like_now(),
            ui_mjs.display()
        );
    }
    Ok(())
}

fn chrono_like_now() -> String {
    let since = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default();
    let secs = since.as_secs();
    let days = secs / 86_400;
    // 简化时间戳（仅日志辨识用），不追求历法精确
    format!(
        "ts{days}-{:02}:{:02}:{:02}",
        (secs % 86_400) / 3600,
        (secs % 3600) / 60,
        secs % 60
    )
}

/** 等待引擎就绪（轮询发现文件 + 探活）。 */
pub fn wait_engine(timeout: Duration) -> Option<Engine> {
    let deadline = std::time::Instant::now() + timeout;
    loop {
        if let Some(engine) = read_console() {
            if ping(&engine) {
                return Some(engine);
            }
        }
        if std::time::Instant::now() >= deadline {
            return None;
        }
        std::thread::sleep(Duration::from_millis(400));
    }
}

/** 连接或拉起：优先复用活着的引擎，否则启动并等待。 */
pub fn connect_or_start() -> Result<Engine, String> {
    if let Some(engine) = read_console() {
        if ping(&engine) {
            return Ok(engine);
        }
    }
    start_engine()?;
    wait_engine(Duration::from_secs(20)).ok_or_else(|| {
        "引擎在 20 秒内未就绪：请确认已安装 Node.js 18+，或手动运行 node ui.mjs 查看报错（engine.log 也有记录）".to_string()
    })
}

/** GET /api/<path>。 */
pub fn get(engine: &Engine, path: &str) -> Result<serde_json::Value, String> {
    let url = format!(
        "http://127.0.0.1:{}/api/{}?t={}",
        engine.port, path, engine.token
    );
    let body = api_agent()
        .get(&url)
        .call()
        .map_err(|error| format!("GET {path} 失败：{error}"))?
        .into_string()
        .map_err(|error| format!("GET {path} 读取失败：{error}"))?;
    serde_json::from_str(&body).map_err(|error| format!("GET {path} 解析失败：{error}"))
}

/** POST /api/<path>。 */
pub fn post(
    engine: &Engine,
    path: &str,
    body: &serde_json::Value,
) -> Result<serde_json::Value, String> {
    let url = format!(
        "http://127.0.0.1:{}/api/{}?t={}",
        engine.port, path, engine.token
    );
    let agent = ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(930))
        .build();
    let response = agent
        .post(&url)
        .set("Content-Type", "application/json")
        .send_string(&body.to_string());
    let response = match response {
        Ok(response) | Err(ureq::Error::Status(_, response)) => response,
        Err(error) => return Err(format!("连接中断，请重新检查实际状态后操作：{error}")),
    };
    let text = response
        .into_string()
        .map_err(|error| format!("POST {path} 读取失败：{error}"))?;
    serde_json::from_str(&text).map_err(|error| format!("POST {path} 解析失败：{error}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn data_home_prefers_env() {
        // AGENTOS_HOME 优先于用户目录（与 Node 侧一致）
        std::env::set_var("AGENTOS_HOME", "D:/tmp/agentos-test-home");
        assert!(data_home().ends_with("agentos-test-home"));
        std::env::remove_var("AGENTOS_HOME");
    }
}
