use serde_json::Value;

pub fn usage_labels(sample: &Value, env: &Value) -> Vec<String> {
    let cpus=sample["cpu"]["allocatedCpus"].as_u64().or(env["smp"].as_u64());
    let cpu=sample["cpu"]["percent"].as_f64().filter(|v|v.is_finite()&&*v>=0.0).map(|v|format!("{v:.1}%")).unwrap_or_else(||"等待有效采样".into());
    let ram=sample["memory"]["hostResidentMb"].as_f64().filter(|v|v.is_finite()&&*v>=0.0).map(|v|format!("{:.2} GB",v/1024.0)).unwrap_or_else(||"暂无可用采样".into());
    let allocated=sample["memory"]["configuredMb"].as_u64().or(env["memMb"].as_u64()).map(|v|format!("{:.1} GB",v as f64/1024.0)).unwrap_or_else(||"未记录".into());
    vec![format!("CPU {cpu} · {} 核",cpus.map(|v|v.to_string()).unwrap_or_else(||"—".into())),format!("宿主驻留 {ram} · 分配 {allocated}")]
}

#[cfg(test)]
mod tests {
    #[test]
    fn missing_metrics_never_become_zero_usage() {
        let labels=super::usage_labels(&serde_json::json!({}),&serde_json::json!({"memMb":4096,"smp":4}));
        assert!(labels[0].contains("等待有效采样"));assert!(labels[1].contains("暂无可用采样"));assert!(labels[1].contains("分配 4.0 GB"));
    }
    #[test]
    fn measured_rss_is_distinct_from_configured_guest_ram() {
        let labels=super::usage_labels(&serde_json::json!({"cpu":{"percent":12.5,"allocatedCpus":6},"memory":{"hostResidentMb":2048.0,"configuredMb":4096}}),&serde_json::json!({}));
        assert_eq!(labels[0],"CPU 12.5% · 6 核");assert_eq!(labels[1],"宿主驻留 2.00 GB · 分配 4.0 GB");
    }
}
