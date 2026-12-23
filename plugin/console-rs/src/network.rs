use serde_json::Value;
use std::{
    collections::{BTreeSet, HashMap},
    time::Instant,
};

#[derive(Default)]
pub struct BatchSelection {
    vm: String,
    pub(crate) selected: BTreeSet<String>,
    pub(crate) confirm: Option<Vec<String>>,
}

impl BatchSelection {
    fn reconcile(&mut self, id: &str, rows: &[&Value]) {
        if self.vm != id {
            *self = Self {
                vm: id.into(),
                ..Self::default()
            };
        }
        let eligible: BTreeSet<&str> = rows
            .iter()
            .filter(|v| can_delete(v))
            .filter_map(|v| v["captureId"].as_str())
            .collect();
        self.selected.retain(|cid| eligible.contains(cid.as_str()));
        if self
            .confirm
            .as_ref()
            .is_some_and(|ids| ids.iter().cloned().collect::<BTreeSet<_>>() != self.selected)
        {
            self.confirm = None;
        }
    }

    fn select_all(&mut self, rows: &[&Value]) {
        self.selected = rows
            .iter()
            .filter(|v| can_delete(v))
            .filter_map(|v| v["captureId"].as_str())
            .take(100)
            .map(str::to_string)
            .collect();
        self.confirm = None;
    }

    pub fn clear(&mut self) {
        self.selected.clear();
        self.confirm = None;
    }
}

pub struct PanelState {
    pub duration_seconds: u32,
    pub max_kib: u32,
    pub refreshed: HashMap<String, Instant>,
    pub received: HashMap<String, Instant>,
    pub delete_confirm: Option<(String, String)>,
    pub batch: BatchSelection,
}

impl Default for PanelState {
    fn default() -> Self {
        Self {
            duration_seconds: 60,
            max_kib: 16384,
            refreshed: HashMap::new(),
            received: HashMap::new(),
            delete_confirm: None,
            batch: BatchSelection::default(),
        }
    }
}

pub struct Summary {
    pub effective: &'static str,
    pub isolated: bool,
    pub can_capture: bool,
    pub can_switch: bool,
}

pub fn summary(id: &str, value: Option<&Value>) -> Summary {
    let mut result = Summary {
        effective: "未知 / 未核验",
        isolated: false,
        can_capture: false,
        can_switch: false,
    };
    let Some(value) = value.filter(|v| v["id"].as_str() == Some(id) && v["isError"] != true) else {
        return result;
    };
    if value["running"] == false && value["mode"] == "stopped" {
        result.effective = "已停止 · 无生效网络";
        result.can_switch = true;
    } else if value["running"] == true && value["verified"] == true {
        if value["mode"] == "isolated" {
            result.isolated = value["isolationVerified"] == true;
            result.effective = if result.isolated {
                "隔离 · 已核验"
            } else {
                "隔离模式 · 隔离边界未核验"
            };
            result.can_capture = true;
        } else if value["mode"] == "internet" {
            result.effective = "NAT 联网 · 已核验";
            result.can_capture = true;
        }
    }
    result
}

pub fn captures<'a>(id: &str, value: Option<&'a Value>) -> Vec<&'a Value> {
    value
        .filter(|v| v["id"].as_str() == Some(id) && v["isError"] != true)
        .and_then(|v| v["captures"].as_array())
        .map(|rows| rows.iter().collect())
        .unwrap_or_default()
}

pub fn active(capture: &Value) -> bool {
    matches!(
        capture["status"].as_str(),
        Some("starting" | "running" | "stopping")
    )
}

pub fn state_label(capture: &Value) -> &'static str {
    match capture["status"].as_str() {
        Some("starting") => "准备中",
        Some("running") => "采集中",
        Some("stopping") => "正在停止",
        Some("completed") => "已完成",
        Some("error") => "失败",
        Some("interrupted") => "已中断",
        _ => "状态未知",
    }
}

pub fn mode_label(mode: Option<&str>) -> &'static str {
    match mode {
        Some("isolated") => "隔离",
        Some("internet") => "NAT 联网",
        _ => "未确认",
    }
}

pub fn valid_capture_id(id: &str) -> bool {
    id.len() == 32
        && id
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}

pub fn can_open(capture: &Value) -> bool {
    matches!(
        capture["status"].as_str(),
        Some("completed" | "error" | "interrupted")
    ) && capture["bytes"]
        .as_u64()
        .is_some_and(|bytes| (24..=134217728).contains(&bytes))
        && capture["sha256"].as_str().is_some_and(|hash| {
            hash.len() == 64
                && hash
                    .bytes()
                    .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
        })
}

pub fn can_delete(capture: &Value) -> bool {
    capture["captureId"].as_str().is_some_and(valid_capture_id)
        && matches!(
            capture["status"].as_str(),
            Some("completed" | "error" | "interrupted")
        )
}

impl crate::App {
    pub(crate) fn refresh_network(&mut self, id: &str) {
        self.network.refreshed.insert(id.into(), Instant::now());
        self.call_tool(
            &format!("network:{id}"),
            "agentos_network_status",
            serde_json::json!({"id":id}),
        );
        self.call_tool(
            &format!("capture-list:{id}"),
            "agentos_capture_list",
            serde_json::json!({"id":id}),
        );
    }

    pub(crate) fn draw_network(&mut self, ui: &mut egui::Ui, id: &str, env: &Value) {
        use crate::{appearance, RichText};
        let p = appearance::colors(ui);
        let network_key = format!("network:{id}");
        let list_key = format!("capture-list:{id}");
        let set_key = format!("network-set:{id}");
        let start_key = format!("capture-start:{id}");
        let stop_key = format!("capture-stop:{id}");
        let open_key = format!("capture-open:{id}");
        let delete_key = format!("capture-delete:{id}");
        let batch_key = format!("capture-delete-many:{id}");
        if self
            .network
            .delete_confirm
            .as_ref()
            .is_some_and(|(vm, _)| vm != id)
        {
            self.network.delete_confirm = None;
        }
        let list = self.results.get(&list_key).cloned();
        let rows = captures(id, list.as_ref());
        self.network.batch.reconcile(id, &rows);
        let has_active = rows.iter().any(|v| active(v));
        let interval = if env["liveStatus"] == "running" || has_active {
            3
        } else {
            10
        };
        if self
            .network
            .refreshed
            .get(id)
            .is_none_or(|t| t.elapsed().as_secs() >= interval)
        {
            self.refresh_network(id);
        }
        let value = self.results.get(&network_key).cloned();
        let fresh = self
            .network
            .received
            .get(id)
            .is_some_and(|t| t.elapsed().as_secs() < 10);
        let state = summary(id, value.as_ref().filter(|_| fresh));
        let configured = value
            .as_ref()
            .filter(|v| v["id"].as_str() == Some(id))
            .and_then(|v| v["configuredMode"].as_str())
            .or_else(|| env["networkMode"].as_str());
        ui.add_space(8.0);
        ui.separator();
        ui.label(
            RichText::new("网络与数据包")
                .size(appearance::BODY)
                .strong()
                .color(p.text),
        );
        ui.label(
            RichText::new(format!("实际网络：{}", state.effective))
                .size(appearance::DESCRIPTION)
                .color(if state.isolated { p.ok } else { p.muted }),
        );
        if state.can_capture
            && !state.isolated
            && value.as_ref().is_some_and(|v| v["mode"] == "isolated")
        {
            ui.label(
                RichText::new("隔离边界尚未完全核验；抓包只复制流量，不改变当前网络。")
                    .size(appearance::SMALL)
                    .color(p.warn),
            );
        }
        ui.label(
            RichText::new(format!(
                "启动配置：{} · 仅供下次启动使用",
                mode_label(configured)
            ))
            .size(appearance::SMALL)
            .color(p.muted),
        );
        if let Some(v) = value.as_ref() {
            if let Some(error) = v["error"].as_str().filter(|s| !s.is_empty()) {
                ui.add(
                    egui::Label::new(RichText::new(error).size(appearance::SMALL).color(p.error))
                        .wrap(),
                );
            } else if let Some(reason) = v["reason"]
                .as_str()
                .filter(|s| !s.is_empty() && fresh && v["id"].as_str() == Some(id))
            {
                ui.add(
                    egui::Label::new(RichText::new(reason).size(appearance::SMALL).color(p.muted))
                        .wrap(),
                );
            }
            if fresh && v["id"].as_str() == Some(id) && v["configurationMatches"] == false {
                ui.colored_label(p.warn, "实际网络与启动配置不同；以上次实际核验为准。");
            }
        }
        if !fresh {
            ui.label(
                RichText::new("等待最新核验；旧结果不作为隔离证明。")
                    .size(appearance::SMALL)
                    .color(p.faint),
            );
        }
        let manage = self.can_manage() && !self.jobs_active;
        crate::control_row(ui, |ui| {
            if ui
                .add_enabled(
                    !self.busy.contains(&network_key) && !self.busy.contains(&list_key),
                    egui::Button::new("刷新网络与抓包"),
                )
                .clicked()
            {
                self.refresh_network(id);
            }
            for (mode, label) in [("isolated", "设置隔离网络"), ("internet", "设置 NAT 联网")]
            {
                if ui
                    .add_enabled(
                        manage
                            && state.can_switch
                            && configured != Some(mode)
                            && !self.busy.contains(&set_key),
                        egui::Button::new(label),
                    )
                    .clicked()
                {
                    self.call_tool(
                        &set_key,
                        "agentos_network_set",
                        serde_json::json!({"id":id,"mode":mode,"confirm":true}),
                    );
                }
            }
        });
        ui.label(
            RichText::new("切换仅在电脑停止后允许；不会自动重启。被动抓包不会启用外网。")
                .size(appearance::SMALL)
                .color(p.faint),
        );
        ui.horizontal_wrapped(|ui| {
            ui.label(RichText::new("时长（秒）").size(appearance::SMALL));
            ui.add(egui::DragValue::new(&mut self.network.duration_seconds).range(5..=900));
            ui.label(RichText::new("文件上限（KiB）").size(appearance::SMALL));
            ui.add(egui::DragValue::new(&mut self.network.max_kib).range(64..=131072).speed(64.0));
            let idle = !self.busy.contains(&start_key) && !self.busy.contains(&stop_key);
            if ui.add_enabled(manage && state.can_capture && list.as_ref().is_some_and(|v| v["id"].as_str() == Some(id) && v["isError"] != true) && !has_active && idle, egui::Button::new("开始抓包")).clicked() {
                self.call_tool(&start_key, "agentos_capture_start", serde_json::json!({"id":id,"durationSeconds":self.network.duration_seconds.clamp(5,900),"maxBytes":self.network.max_kib.clamp(64,131072) * 1024}));
            }
        });
        ui.label(
            RichText::new("默认 60 秒 / 16 MiB · 保存此电脑的 PCAP；运行时约每 3 秒刷新。")
                .size(appearance::SMALL)
                .color(p.faint),
        );
        for key in [
            &set_key,
            &start_key,
            &stop_key,
            &open_key,
            &delete_key,
            &batch_key,
            &list_key,
        ] {
            if let Some(result) = self.results.get(key) {
                if result["isError"] == true {
                    ui.add(
                        egui::Label::new(
                            RichText::new(
                                result["error"]
                                    .as_str()
                                    .unwrap_or("操作未完成，请刷新实际状态"),
                            )
                            .size(appearance::SMALL)
                            .color(p.error),
                        )
                        .wrap(),
                    );
                }
            }
        }
        if self
            .results
            .get(&delete_key)
            .is_some_and(|v| v["deleted"] == true && v["id"].as_str() == Some(id))
        {
            ui.label(
                RichText::new("抓包已删除；已导出的副本保留。")
                    .size(appearance::SMALL)
                    .color(p.ok),
            );
        }
        let batch_idle = !self.busy.contains(&batch_key) && !self.busy.contains(&delete_key);
        if !rows.is_empty() {
            ui.add_space(8.0);
            crate::control_row(ui, |ui| {
                let editing = manage && batch_idle && self.network.batch.confirm.is_none();
                if ui
                    .add_enabled(
                        editing && rows.iter().any(|v| can_delete(v)),
                        egui::Button::new("全选已结束"),
                    )
                    .on_hover_text("只选已完成、失败或中断的记录；每批最多 100 条")
                    .clicked()
                {
                    self.network.batch.select_all(&rows);
                    self.network.delete_confirm = None;
                }
                if ui
                    .add_enabled(
                        editing && !self.network.batch.selected.is_empty(),
                        egui::Button::new("清空选择"),
                    )
                    .clicked()
                {
                    self.network.batch.clear();
                }
                ui.label(
                    RichText::new(format!(
                        "已选 {} 条 / 最多 100 条",
                        self.network.batch.selected.len()
                    ))
                    .size(appearance::SMALL)
                    .color(p.muted),
                );
                if ui
                    .add_enabled(
                        editing && !self.network.batch.selected.is_empty(),
                        egui::Button::new(RichText::new("批量删除").color(p.error)),
                    )
                    .clicked()
                {
                    self.network.delete_confirm = None;
                    self.network.batch.confirm =
                        Some(self.network.batch.selected.iter().cloned().collect());
                }
            });
            ui.label(
                RichText::new("正在采集的记录不可勾选，批量删除时也会自动跳过。")
                    .size(appearance::SMALL)
                    .color(p.faint),
            );
        }
        if let Some(ids) = self.network.batch.confirm.clone() {
            ui.add(
                egui::Label::new(
                    RichText::new(format!(
                        "确认永久删除所选 {} 条抓包及原始 PCAP？无法恢复，已导出的副本保留。",
                        ids.len()
                    ))
                    .size(appearance::SMALL)
                    .color(p.warn),
                )
                .wrap(),
            );
            ui.collapsing("查看所选抓包 ID", |ui| {
                for cid in &ids {
                    ui.label(RichText::new(cid).monospace().size(appearance::SMALL));
                }
            });
            crate::control_row(ui, |ui| {
                if ui
                    .add_enabled(
                        manage && batch_idle && !ids.is_empty(),
                        egui::Button::new(RichText::new("确认批量删除").color(p.error)),
                    )
                    .clicked()
                {
                    self.network.batch.clear();
                    self.results.remove(&batch_key);
                    self.results.remove(&delete_key);
                    self.call_tool(
                        &batch_key,
                        "agentos_capture_delete_many",
                        serde_json::json!({"id":id,"captureIds":ids,"confirm":true}),
                    );
                }
                if ui.button("取消批量删除").clicked() {
                    self.network.batch.confirm = None;
                }
            });
        }
        if self.busy.contains(&batch_key) {
            ui.label(
                RichText::new("正在逐条清理所选旧抓包…")
                    .size(appearance::SMALL)
                    .color(p.muted),
            );
        }
        if let Some(result) = self
            .results
            .get(&batch_key)
            .filter(|v| v["id"].as_str() == Some(id) && v["results"].is_array())
        {
            ui.label(
                RichText::new(format!(
                    "上次批量结果：已删除 {} 条 · 跳过 {} 条 · 失败 {} 条",
                    result["deleted"], result["skipped"], result["failed"]
                ))
                .size(appearance::DESCRIPTION)
                .color(if result["failed"].as_u64().unwrap_or(0) > 0 {
                    p.warn
                } else {
                    p.ok
                }),
            );
            for item in result["results"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|v| v["status"] != "deleted")
            {
                let short: String = item["captureId"]
                    .as_str()
                    .unwrap_or("")
                    .chars()
                    .take(12)
                    .collect();
                ui.add(
                    egui::Label::new(
                        RichText::new(format!(
                            "{} · {}：{}",
                            short,
                            if item["status"] == "skipped" {
                                "已跳过"
                            } else {
                                "未删除"
                            },
                            item["message"].as_str().unwrap_or("请刷新列表核对")
                        ))
                        .size(appearance::SMALL)
                        .color(p.muted),
                    )
                    .wrap(),
                );
            }
        }
        if rows.is_empty() {
            ui.label(
                RichText::new(if self.busy.contains(&list_key) {
                    "正在读取抓包记录…"
                } else {
                    "暂无可显示的抓包记录"
                })
                .size(appearance::SMALL)
                .color(p.muted),
            );
        }
        for capture in rows {
            let capture_id = capture["captureId"].as_str().unwrap_or("");
            let short_id = capture_id.chars().take(12).collect::<String>();
            ui.add_space(5.0);
            ui.horizontal_wrapped(|ui| {
                let mut selected = self.network.batch.selected.contains(capture_id);
                let selectable = manage
                    && batch_idle
                    && can_delete(capture)
                    && self.network.batch.confirm.is_none()
                    && (selected || self.network.batch.selected.len() < 100);
                if ui
                    .add_enabled(
                        selectable,
                        egui::Checkbox::new(
                            &mut selected,
                            RichText::new(format!("{} · {}", short_id, state_label(capture)))
                                .size(appearance::DESCRIPTION),
                        ),
                    )
                    .on_hover_text(format!("选择抓包 {short_id}"))
                    .changed()
                {
                    if selected {
                        self.network.batch.selected.insert(capture_id.to_string());
                    } else {
                        self.network.batch.selected.remove(capture_id);
                    }
                    self.network.delete_confirm = None;
                }
                let valid = valid_capture_id(capture_id);
                if active(capture)
                    && ui
                        .add_enabled(
                            manage
                                && valid
                                && capture["status"] != "stopping"
                                && !self.busy.contains(&stop_key),
                            egui::Button::new("停止抓包"),
                        )
                        .clicked()
                {
                    self.call_tool(
                        &stop_key,
                        "agentos_capture_stop",
                        serde_json::json!({"id":id,"captureId":capture_id}),
                    );
                }
                if can_open(capture)
                    && ui
                        .add_enabled(
                            manage && valid && !self.busy.contains(&open_key),
                            egui::Button::new("打开 PCAP 文件夹"),
                        )
                        .clicked()
                {
                    let body = serde_json::json!({"id":id,"captureId":capture_id});
                    self.spawn_call(&open_key, move |engine| {
                        crate::api::post(engine, "capture-open", &body)
                    });
                }
                if ui
                    .add_enabled(
                        manage
                            && can_delete(capture)
                            && batch_idle
                            && self.network.batch.confirm.is_none(),
                        egui::Button::new(RichText::new("删除抓包").color(p.error)),
                    )
                    .on_hover_text("删除此记录和原始 PCAP；正在采集的记录不可删除")
                    .clicked()
                {
                    self.network.delete_confirm = Some((id.to_string(), capture_id.to_string()));
                }
            });
            if self
                .network
                .delete_confirm
                .as_ref()
                .is_some_and(|(vm, selected)| vm == id && selected == capture_id)
            {
                ui.add(egui::Label::new(RichText::new(format!("确认永久删除抓包 {short_id} 的原始 PCAP 和记录？无法恢复，已导出的副本保留。")).size(appearance::SMALL).color(p.warn)).wrap());
                crate::control_row(ui, |ui| {
                    if ui
                        .add_enabled(
                            manage
                                && can_delete(capture)
                                && batch_idle
                                && self.network.batch.confirm.is_none(),
                            egui::Button::new(RichText::new("确认删除抓包").color(p.error)),
                        )
                        .clicked()
                    {
                        self.network.delete_confirm = None;
                        self.results.remove(&delete_key);
                        self.call_tool(
                            &delete_key,
                            "agentos_capture_delete",
                            serde_json::json!({"id":id,"captureId":capture_id,"confirm":true}),
                        );
                    }
                    if ui.button("取消删除").clicked() {
                        self.network.delete_confirm = None;
                    }
                });
            }
            let bytes = capture["bytes"]
                .as_u64()
                .map(|n| format!("{:.1} KiB", n as f64 / 1024.0))
                .unwrap_or_else(|| "大小待确认".into());
            let packets = capture["packets"]
                .as_u64()
                .map(|n| format!("{n} 包"))
                .unwrap_or_else(|| "包数待确认".into());
            ui.label(
                RichText::new(format!(
                    "{bytes} · {packets} · 开始：{}",
                    capture["startedAt"].as_str().unwrap_or("未记录")
                ))
                .size(appearance::SMALL)
                .color(p.muted),
            );
            if let Some(mode) = capture["networkMode"].as_str() {
                ui.label(
                    RichText::new(format!("采集时网络模式：{}", mode_label(Some(mode))))
                        .size(appearance::SMALL)
                        .color(p.muted),
                );
            }
            if let Some(finished) = capture["finishedAt"].as_str() {
                ui.label(
                    RichText::new(format!("结束：{finished}"))
                        .size(appearance::SMALL)
                        .color(p.muted),
                );
            }
            if let Some(reason) = capture["reason"].as_str().filter(|s| !s.is_empty()) {
                ui.add(
                    egui::Label::new(RichText::new(reason).size(appearance::SMALL).color(p.muted))
                        .wrap(),
                );
            }
            if let Some(hash) = capture["sha256"].as_str().filter(|s| !s.is_empty()) {
                ui.add(
                    egui::Label::new(
                        RichText::new(format!("SHA256 {hash}"))
                            .monospace()
                            .size(appearance::SMALL)
                            .color(p.faint),
                    )
                    .wrap(),
                );
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn batch_selection_prunes_active_missing_records_and_clears_on_vm_change() {
        let a = "a".repeat(32);
        let b = "b".repeat(32);
        let rows = vec![
            json!({"captureId":a,"status":"completed"}),
            json!({"captureId":b,"status":"running"}),
        ];
        let mut batch = BatchSelection::default();
        batch.reconcile("vm-a", &rows.iter().collect::<Vec<_>>());
        batch.select_all(&rows.iter().collect::<Vec<_>>());
        assert_eq!(
            batch.selected.iter().cloned().collect::<Vec<_>>(),
            vec![a.clone()]
        );
        batch.confirm = Some(vec![a.clone()]);
        let changed = vec![json!({"captureId":a,"status":"running"})];
        batch.reconcile("vm-a", &changed.iter().collect::<Vec<_>>());
        assert!(batch.selected.is_empty());
        assert!(batch.confirm.is_none());
        batch.select_all(&rows.iter().collect::<Vec<_>>());
        batch.confirm = Some(vec![a]);
        batch.reconcile("vm-b", &rows.iter().collect::<Vec<_>>());
        assert!(batch.selected.is_empty());
        assert!(batch.confirm.is_none());
        batch.select_all(&rows.iter().collect::<Vec<_>>());
        batch.reconcile("vm-b", &[]);
        assert!(batch.selected.is_empty());
    }

    #[test]
    fn batch_selection_is_bounded_and_confirmation_pins_exact_ids() {
        let rows: Vec<Value> = (0..105)
            .map(|i| json!({"captureId":format!("{i:032x}"),"status":"completed"}))
            .collect();
        let mut batch = BatchSelection::default();
        batch.reconcile("vm-a", &rows.iter().collect::<Vec<_>>());
        batch.select_all(&rows.iter().collect::<Vec<_>>());
        assert_eq!(batch.selected.len(), 100);
        batch.confirm = Some(batch.selected.iter().cloned().collect());
        batch.reconcile("vm-a", &rows.iter().collect::<Vec<_>>());
        assert_eq!(batch.confirm.as_ref().unwrap().len(), 100);
        batch.selected.remove(&format!("{:032x}", 0));
        batch.reconcile("vm-a", &rows.iter().collect::<Vec<_>>());
        assert!(batch.confirm.is_none());
    }

    #[test]
    fn deletion_accepts_legacy_final_records_without_hash_but_rejects_active_unknown_or_invalid_ids(
    ) {
        for status in ["completed", "error", "interrupted"] {
            assert!(can_delete(
                &json!({"captureId":"0123456789abcdef0123456789abcdef","status":status})
            ));
        }
        for status in ["starting", "running", "stopping", "unknown", ""] {
            assert!(!can_delete(
                &json!({"captureId":"0123456789abcdef0123456789abcdef","status":status})
            ));
        }
        assert!(!can_delete(
            &json!({"captureId":"../outside","status":"completed"})
        ));
    }

    #[test]
    fn isolation_requires_actual_running_verified_state_for_the_selected_vm() {
        let verified = json!({"id":"vm-a","running":true,"mode":"isolated","configuredMode":"internet","verified":true,"isolationVerified":true});
        let result = summary("vm-a", Some(&verified));
        assert!(result.isolated);
        assert!(result.can_capture);
        assert!(!result.can_switch);
        assert_eq!(result.effective, "隔离 · 已核验");
        assert!(!summary("vm-b", Some(&verified)).isolated);
        let mut unverified = verified.clone();
        unverified["isolationVerified"] = json!(false);
        assert!(!summary("vm-a", Some(&unverified)).isolated);
        assert!(summary("vm-a", Some(&unverified)).can_capture);
        assert_eq!(
            summary("vm-a", Some(&unverified)).effective,
            "隔离模式 · 隔离边界未核验"
        );
    }

    #[test]
    fn configured_isolation_and_stopped_vm_are_not_effective_isolation() {
        let configured = json!({"id":"vm-a","running":true,"mode":"unknown","configuredMode":"isolated","verified":false});
        assert_eq!(
            summary("vm-a", Some(&configured)).effective,
            "未知 / 未核验"
        );
        assert!(!summary("vm-a", Some(&configured)).can_switch);
        let stopped =
            json!({"id":"vm-a","running":false,"mode":"stopped","configuredMode":"isolated"});
        let result = summary("vm-a", Some(&stopped));
        assert_eq!(result.effective, "已停止 · 无生效网络");
        assert!(!result.isolated);
        assert!(!result.can_capture);
        assert!(result.can_switch);
    }

    #[test]
    fn verified_internet_allows_capture_without_claiming_isolation() {
        let online = json!({"id":"vm-a","running":true,"mode":"internet","verified":true,"isolationVerified":false});
        let result = summary("vm-a", Some(&online));
        assert_eq!(result.effective, "NAT 联网 · 已核验");
        assert!(result.can_capture);
        assert!(!result.isolated);
        assert!(!result.can_switch);
        assert!(!summary("vm-a", None).can_capture);
    }

    #[test]
    fn capture_list_refuses_results_from_a_previously_selected_vm() {
        let list = json!({"id":"vm-a","captures":[{"captureId":"0123456789abcdef0123456789abcdef","status":"running","bytes":24,"packets":0}]});
        assert_eq!(captures("vm-a", Some(&list)).len(), 1);
        assert!(captures("vm-b", Some(&list)).is_empty());
        let error = json!({"id":"vm-a","isError":true,"captures":[{"captureId":"0123456789abcdef0123456789abcdef","status":"completed"}]});
        assert!(captures("vm-a", Some(&error)).is_empty());
    }

    #[test]
    fn only_final_captures_with_a_complete_artifact_can_be_opened() {
        let completed = json!({"captureId":"0123456789abcdef0123456789abcdef","status":"completed","bytes":24,"sha256":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"});
        assert!(can_open(&completed));
        let mut interrupted = completed.clone();
        interrupted["status"] = json!("interrupted");
        assert!(can_open(&interrupted));
        interrupted["bytes"] = json!(0);
        interrupted["sha256"] = Value::Null;
        assert!(!can_open(&interrupted));
        let mut running = completed.clone();
        running["status"] = json!("running");
        assert!(!can_open(&running));
    }
}
