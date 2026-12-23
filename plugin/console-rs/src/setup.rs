use super::*;

pub(super) fn primary_button(ui: &mut egui::Ui, label: &str, enabled: bool) -> egui::Response {
    let p = colors(ui);
    let font=egui::TextStyle::Button.resolve(ui.style());
    let galley=ui.painter().layout_no_wrap(label.into(),font,Color32::WHITE);
    let size=(galley.size()+2.0*ui.spacing().button_padding).max(egui::vec2(136.0,appearance::CONTROL_HEIGHT));
    // Button uses its parent's text alignment; give this control a bounded centered parent.
    ui.allocate_ui_with_layout(size,egui::Layout::centered_and_justified(egui::Direction::LeftToRight),|ui|{
        ui.add_enabled(enabled,egui::Button::new(RichText::new(label).strong().color(Color32::WHITE))
            .fill(p.accent).rounding(Rounding::same(8.0)).min_size(size))
    }).inner
}

impl App {
    pub(super) fn can_manage(&self) -> bool {
        self.results
            .get("permission")
            .and_then(|v| v["canManage"].as_bool())
            .unwrap_or(false)
    }

    pub(super) fn draw_permission(&mut self, ui: &mut egui::Ui) {
        let p = colors(ui);
        if self.can_manage() {
            ui.horizontal(|ui| {
                badge(ui, "本次控制台可管理 Guest", p.ok);
                if ui.button("关闭权限").clicked() {
                    self.spawn_call("permission", |e| {
                        api::post(
                            e,
                            "session-permission",
                            &serde_json::json!({"enable":false}),
                        )
                    });
                }
            });
            return;
        }
        card(ui, p.panel, |ui| {
            ui.label(
                RichText::new("允许本次控制台管理电脑")
                    .strong()
                    .color(p.text),
            );
            ui.label(RichText::new("开启后可创建、启停和操作 Guest，并在 Guest 内执行 root 命令。仅作用于本地引擎会话；不会开启外部 MCP 权限。").size(appearance::SMALL).color(p.muted));
            ui.checkbox(
                &mut self.permission_confirm,
                "我了解并允许本次 Guest 管理操作",
            );
            if ui
                .add_enabled(
                    self.permission_confirm && !self.busy.contains("permission"),
                    egui::Button::new("允许本次管理"),
                )
                .clicked()
            {
                self.spawn_call("permission", |e| {
                    api::post(
                        e,
                        "session-permission",
                        &serde_json::json!({"enable":true,"confirm":true}),
                    )
                });
            }
            if let Some(error) = self
                .results
                .get("permission")
                .and_then(|v| v["error"].as_str())
            {
                ui.colored_label(p.error, error);
            }
        });
    }

    pub(super) fn draw_setup(&mut self, ui: &mut egui::Ui) {
        let p = colors(ui);
        appearance::page_header(ui,"环境准备","配齐环境，再开始工作","一次检查 QEMU、Docker 和 WSL2。只补齐缺少的组件，已有环境继续保留。");
        egui::ScrollArea::vertical().id_source("setup-scroll").show(ui, |ui| {
            ui.horizontal(|ui| {
                if ui.add_enabled(!self.busy.contains("setup-plan") && !self.jobs_active, egui::Button::new("重新检测")).clicked() {
                    self.get("setup-plan", "setup-plan"); self.get("backends", "backend_list");
                }
                if self.busy.contains("setup-plan") { ui.add(egui::Spinner::new().size(16.0)); ui.label("正在检查组件与服务状态…"); }
            });
            ui.add_space(10.0);
            let plan = self.results.get("setup-plan").cloned().unwrap_or_default();
            if let Some(error) = plan["error"].as_str() { ui.colored_label(p.error, error); }
            let steps = plan["steps"].as_array().cloned().unwrap_or_default();
            for step in &steps {
                let id = step["id"].as_str().unwrap_or("");
                let state = step["state"].as_str().unwrap_or("");
                card(ui, p.panel, |ui| {
                    ui.horizontal(|ui| {
                        if state == "install" {
                            let mut checked = self.setup_selected.contains(id);
                            if ui.add_enabled(!self.jobs_active, egui::Checkbox::new(&mut checked, "")).changed() {
                                if checked { self.setup_selected.insert(id.into()); } else { self.setup_selected.remove(id); }
                                self.setup_confirm = false;
                            }
                        }
                        ui.label(RichText::new(step["title"].as_str().unwrap_or("")).size(appearance::SECTION).strong().color(p.text));
                        badge(ui, match state { "ready" => "已就绪", "install" => "待安装", "attention" => "需要操作", "manual" => "手动准备", _ => "缺少前置条件" }, if state == "ready" { p.ok } else { p.warn });
                    });
                    ui.label(RichText::new(step["message"].as_str().unwrap_or("")).size(appearance::DESCRIPTION).color(p.muted));
                    if state != "ready" {
                        if let Some(url) = step["url"].as_str() { ui.hyperlink_to("官方安装说明 ↗", url); }
                    }
                    if state == "install" {
                        egui::CollapsingHeader::new(format!("查看安装计划 · {id}")).show(ui, |ui| {
                            let command = step["command"].as_array().map(|args| args.iter().filter_map(|v| v.as_str()).collect::<Vec<_>>().join(" ")).unwrap_or_default();
                            ui.label(RichText::new(command).size(appearance::SMALL).monospace().color(p.muted));
                        });
                    }
                });
                ui.add_space(8.0);
            }
            if !steps.is_empty() && steps.iter().all(|step| step["state"] == "ready") {
                card(ui, p.selected, |ui| {
                    ui.label(RichText::new("所有环境已就绪").size(appearance::SECTION).strong().color(p.text));
                    ui.label(RichText::new("运行组件已通过当前检测，可以开始安装系统。 ").color(p.muted));
                    if primary_button(ui, "选择并安装系统", true).clicked() { self.page = Page::Create; self.get("backends", "backend_list"); }
                });
            } else if !steps.is_empty() {
                card(ui, p.selected, |ui| {
                    ui.label(RichText::new("准备好以后，一键补齐").size(appearance::SECTION).strong().color(p.text));
                    ui.label(RichText::new(plan["notice"].as_str().unwrap_or("")).size(appearance::SMALL).color(p.muted));
                    ui.checkbox(&mut self.setup_confirm, "我同意安装选中组件、相应许可条款和可能的系统功能变更");
                    ui.add_space(6.0);
                    ui.horizontal(|ui| {
                        if primary_button(ui, "一键配齐所选环境", self.setup_confirm && !self.setup_selected.is_empty() && !self.jobs_active && !self.busy.contains("setup-start")).clicked() {
                            let selected: Vec<_> = self.setup_selected.iter().cloned().collect();
                            let body = serde_json::json!({"planId":plan["id"],"selected":selected,"confirm":true});
                            self.spawn_call("setup-start", move |e| api::post(e, "setup-start", &body));
                        }
                        if ui.button("继续安装系统 →").clicked() { self.page = Page::Create; self.get("backends", "backend_list"); }
                    });
                });
            }
            if let Some(error) = self.results.get("setup-start").and_then(|v| v["error"].as_str()) { ui.colored_label(p.error, error); }
            ui.add_space(12.0);
            self.draw_job(ui, "setup");
        });
    }

    pub(super) fn draw_job(&mut self, ui: &mut egui::Ui, kind: &str) {
        let p = colors(ui);
        let job = self
            .results
            .get("jobs")
            .and_then(|v| v.get(kind))
            .cloned()
            .unwrap_or_default();
        let status = job["status"].as_str().unwrap_or("idle");
        if status == "idle" || (kind == "setup" && status == "ready") {
            return;
        }
        card(ui, p.panel, |ui| {
            ui.horizontal(|ui| {
                ui.label(
                    RichText::new(job["title"].as_str().unwrap_or("操作进度"))
                        .strong()
                        .size(appearance::SECTION)
                        .color(p.text),
                );
                badge(
                    ui,
                    match status {
                        "running" => "进行中",
                        "ready" => "已就绪",
                        "attention" => "等待操作",
                        "cancelled" => "后续步骤已停止",
                        "error" => "失败",
                        _ => "未完成",
                    },
                    if status == "ready" {
                        p.ok
                    } else if status == "error" {
                        p.error
                    } else {
                        p.warn
                    },
                );
            });
            ui.add(
                egui::ProgressBar::new(job["progress"].as_f64().unwrap_or(0.0) as f32)
                    .desired_width(ui.available_width().max(1.0)),
            );
            if let Some(steps) = job["steps"].as_array() {
                for step in steps {
                    ui.horizontal(|ui| {
                        let raw_state = step["state"].as_str().unwrap_or("");
                        let state = match (status, raw_state) {
                            ("error", "running") => "error",
                            ("error" | "cancelled", "queued") => "skipped",
                            ("cancelled", "running") => "cancelled",
                            _ => raw_state,
                        };
                        if state == "running" {
                            ui.add_sized([18.0,24.0],egui::Spinner::new().size(18.0));
                        } else {
                            ui.allocate_exact_size(egui::vec2(18.0,24.0),egui::Sense::hover());
                        }
                        badge_min_width(
                            ui,
                            match state {
                                "ready" => "完成",
                                "running" => "执行中",
                                "error" => "失败",
                                "attention" => "待操作",
                                "skipped" => "未执行",
                                "cancelled" => "已停止",
                                _ => "待处理",
                            },
                            match state {
                                "ready" => p.ok,
                                "error" => p.error,
                                _ => p.muted,
                            },
                            60.0,
                        );
                        ui.add(egui::Label::new(RichText::new(step["title"].as_str().unwrap_or("")).color(p.text)).wrap_mode(egui::TextWrapMode::Extend));
                    });
                    if let Some(message)=step["message"].as_str().filter(|s|!s.is_empty()) {
                        ui.label(
                            RichText::new(message)
                                .size(appearance::SMALL)
                                .color(p.muted),
                        );
                    }
                }
            }
            if let Some(message) = job["message"].as_str() {
                ui.label(RichText::new(message).color(if status == "error" {
                    p.error
                } else {
                    p.muted
                }));
            }
            if status == "running" {
                ui.label(RichText::new("可切换页面，安装会继续。停止后续步骤不会强杀安装器，也不会删除已创建的系统。").size(appearance::SMALL).color(p.faint));
                if ui.button("停止后续步骤").clicked() {
                    let kind = kind.to_string();
                    self.spawn_call("cancel-job", move |e| {
                        api::post(e, "cancel-job", &serde_json::json!({"kind":kind}))
                    });
                }
            }
            if let Some(id) = job["environmentId"].as_str() {
                if ui.button("在我的电脑中查看 →").clicked() {
                    self.select_environment(Some(id.into()));
                    self.page = Page::Overview;
                    self.get("envs", "envs");
                }
            }
        });
    }

    pub(super) fn draw_delete_confirmation(&mut self, ctx: &egui::Context) {
        let p = appearance::palette(self.preferences.dark);
        let Some(id) = self.pending_delete.clone() else {
            return;
        };
        egui::Window::new("删除这台电脑？")
            .collapsible(false)
            .resizable(false)
            .anchor(egui::Align2::CENTER_CENTER, [0.0, 0.0])
            .show(ctx, |ui| {
                ui.label("系统磁盘和快照将被删除。请输入下方电脑 ID 确认：");
                ui.label(RichText::new(&id).monospace().strong().color(p.text));
                ui.add(appearance::text_edit(&mut self.delete_confirmation));
                ui.horizontal(|ui| {
                    if ui.button("保留电脑").clicked() {
                        self.pending_delete = None;
                    }
                    if ui
                        .add_enabled(
                            self.delete_confirmation == id,
                            egui::Button::new(RichText::new("确认删除").color(p.error)),
                        )
                        .clicked()
                    {
                        self.call_tool(
                            "delete",
                            "agentos_env_delete",
                            serde_json::json!({"id":id,"confirm":true}),
                        );
                        self.pending_delete = None;
                    }
                });
            });
    }
}
