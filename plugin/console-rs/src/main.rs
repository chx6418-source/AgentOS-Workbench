// AgentOS 原生控制台（CetaMesh 插件）—— egui 原生窗口，无网页依赖。
//
// 视觉对齐 CetaMesh 当前 tokens.css：暖纸底、鼠尾草绿、柔和描边。
//
// 我的电脑 / 安装系统 / 环境准备 / 设置；长时间安装通过后台任务展示进度。
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod api;
mod appearance;
mod files;
mod mobile;
mod linux;
mod windows_install;
mod resources;
mod window_chrome;
mod native_resize;
mod setup;
mod network;
use setup::primary_button;

use std::collections::{HashMap, HashSet};
use std::sync::mpsc::{self, Receiver, Sender};

use egui::{Color32, Frame, Margin, RichText, Rounding, Stroke};

use appearance::{colors, Preferences};

#[derive(Clone, Copy, PartialEq)]
enum Page {
    Overview,
    Create,
    Setup,
    Settings,
}

#[derive(Clone)]
enum Event {
    Picked {
        target: String,
        result: Result<Option<String>, String>,
    },
    Connected(Result<api::Engine, String>),
    Done {
        key: String,
        result: Result<serde_json::Value, String>,
    },
}

struct App {
    tx: Sender<Event>,
    rx: Receiver<Event>,
    engine: Option<api::Engine>,
    connect_error: Option<String>,
    page: Page,
    results: HashMap<String, serde_json::Value>,
    busy: HashSet<String>,
    // 环境详情选中 + 输入
    selected_env: Option<String>,
    cmd_buf: String,
    exec_out: String,
    snap_label: String,
    snap_out: String,
    attach_port: String,
    // 新建向导输入
    wizard_backend: String,
    selected_entry: Option<String>,
    opt_mem: String,
    opt_cpus: String,
    opt_cpu_preference: String,
    opt_disk: String,
    opt_iso: String,
    opt_image: String,
    opt_install_dir: String,
    use_local_image: bool,
    opt_linux_desktop: bool,
    opt_windows_automatic: bool,
    opt_windows_index: String,
    opt_windows_locale: String,
    preferences: Preferences,
    default_install_dir_input: String,
    preferences_error: Option<String>,
    picker_error: Option<String>,
    picker_busy: bool,
    create_note: Option<String>,
    // 设置页
    settings_out: String,
    mobile: mobile::MobileForm,
    network: network::PanelState,
    last_envs_refresh: std::time::Instant,
    last_runtime_refresh: std::time::Instant,
    runtime_received: Option<std::time::Instant>,
    last_jobs_refresh: std::time::Instant,
    jobs_active: bool,
    setup_selected: HashSet<String>,
    setup_confirm: bool,
    permission_confirm: bool,
    install_confirm: bool,
    show_all_systems: bool,
    pending_delete: Option<String>,
    delete_confirmation: String,
}

impl App {
    fn select_environment(&mut self, next: Option<String>) {
        if self.selected_env != next {
            self.network.batch.clear();
            self.network.delete_confirm = None;
        }
        self.selected_env = next;
    }

    fn save_preferences(&mut self) {
        self.preferences_error = self
            .preferences
            .save_to(&api::data_home().join("console-preferences.json"))
            .err();
    }

    fn draw_theme_switch(&mut self, ui: &mut egui::Ui) {
        ui.horizontal(|ui| {
            for (dark, title) in [(false, "白色"), (true, "黑色")] {
                if ui
                    .selectable_label(self.preferences.dark == dark, title)
                    .clicked()
                {
                    self.preferences.dark = dark;
                    appearance::apply(ui.ctx(), dark);
                    self.save_preferences();
                }
            }
        });
    }

    fn pick_path(&mut self, target: &str) {
        if self.picker_busy {
            return;
        }
        self.picker_busy = true;
        let initial = match target {
            "default" => self.default_install_dir_input.clone(),
            _ => self.opt_install_dir.clone(),
        };
        let target = target.to_string();
        let tx = self.tx.clone();
        std::thread::spawn(move || {
            let result = files::choose(&target, &initial);
            let _ = tx.send(Event::Picked { target, result });
        });
    }

    fn new(cc: &eframe::CreationContext<'_>) -> Self {
        window_chrome::install(cc);
        load_cjk_fonts(&cc.egui_ctx);
        let preferences =
            Preferences::load_from(&api::data_home().join("console-preferences.json"));
        appearance::apply(&cc.egui_ctx, preferences.dark);
        let install_dir = if preferences.default_install_dir.is_empty() {
            api::data_home()
                .join("computers")
                .to_string_lossy()
                .into_owned()
        } else {
            preferences.default_install_dir.clone()
        };
        let (tx, rx) = mpsc::channel();
        // 启动即后台连接（复用活引擎或拉起 Node 引擎），窗口立即可见
        {
            let tx = tx.clone();
            std::thread::spawn(move || {
                let _ = tx.send(Event::Connected(api::connect_or_start()));
            });
        }
        Self {
            tx,
            rx,
            engine: None,
            connect_error: None,
            page: Page::Overview,
            results: HashMap::new(),
            busy: HashSet::new(),
            selected_env: None,
            cmd_buf: String::new(),
            exec_out: String::new(),
            snap_label: "clean".into(),
            snap_out: String::new(),
            attach_port: String::new(),
            wizard_backend: "qemu".into(),
            selected_entry: Some("qemu-ubuntu-24.04".into()),
            opt_mem: "2048".into(),
            opt_cpus: "2".into(),
            opt_cpu_preference: "auto".into(),
            opt_disk: "20".into(),
            opt_iso: String::new(),
            opt_image: String::new(),
            opt_install_dir: install_dir.clone(),
            use_local_image: false,
            opt_linux_desktop: true,
            opt_windows_automatic: true,
            opt_windows_index: "1".into(),
            opt_windows_locale: "zh-CN".into(),
            preferences,
            default_install_dir_input: install_dir.clone(),
            preferences_error: None,
            picker_error: None,
            picker_busy: false,
            create_note: None,
            settings_out: String::new(),
            mobile: mobile::MobileForm::default(),
            network: network::PanelState::default(),
            last_envs_refresh: std::time::Instant::now() - std::time::Duration::from_secs(10),
            last_runtime_refresh: std::time::Instant::now(),
            runtime_received: None,
            last_jobs_refresh: std::time::Instant::now(),
            jobs_active: false,
            setup_selected: HashSet::new(),
            setup_confirm: false,
            permission_confirm: false,
            install_confirm: false,
            show_all_systems: false,
            pending_delete: None,
            delete_confirmation: String::new(),
        }
    }

    fn busy_end(&mut self, key: &str) {
        self.busy.remove(key);
    }

    /** 在后台线程执行一次 API 调用，结果以 Event::Done{key} 回来。 */
    fn spawn_call(
        &mut self,
        key: &str,
        f: impl FnOnce(&api::Engine) -> Result<serde_json::Value, String> + Send + 'static,
    ) {
        if self.busy.contains(key) {
            return;
        }
        let Some(engine) = self.engine.clone() else {
            return;
        };
        let tx = self.tx.clone();
        let key = key.to_string();
        self.busy.insert(key.clone());
        std::thread::spawn(move || {
            let result = f(&engine);
            let _ = tx.send(Event::Done { key, result });
        });
    }

    fn get(&mut self, key: &str, path: &str) {
        let path = path.to_string();
        self.spawn_call(key, move |engine| api::get(engine, &path));
    }

    fn call_tool(&mut self, key: &str, tool: &str, args: serde_json::Value) {
        let body = serde_json::json!({ "tool": tool, "args": args });
        self.spawn_call(key, move |engine| api::post(engine, "call", &body));
    }

    fn refresh_envs_if_stale(&mut self) {
        if self.engine.is_some()
            && self.last_envs_refresh.elapsed() > std::time::Duration::from_secs(5)
            && !self.busy.contains("envs")
        {
            self.last_envs_refresh = std::time::Instant::now();
            self.get("envs", "envs");
        }
    }

    fn handle_events(&mut self) {
        while let Ok(event) = self.rx.try_recv() {
            match event {
                Event::Picked { target, result } => {
                    self.picker_busy = false;
                    if result.is_ok() { self.picker_error = None; }
                    match result {
                        Ok(Some(value)) => {
                            match target.as_str() {
                                "install" => self.opt_install_dir = value,
                                "default" => self.default_install_dir_input = value,
                                "iso" => self.opt_iso = value,
                                "image" => self.opt_image = value,
                                "android-sdk" => self.mobile.android_sdk = value,
                                "ios-key" => self.mobile.ios_key = value,
                                "ios-known" => self.mobile.ios_known_hosts = value,
                                "mobile-app" => self.mobile.app_path = value,
                                _ => {}
                            }
                            self.install_confirm = false;
                        }
                        Err(message) => self.picker_error = Some(message),
                        _ => {}
                    }
                }
                Event::Connected(result) => match result {
                    Ok(engine) => {
                        self.connect_error = None;
                        self.engine = Some(engine);
                        self.get("backends", "backend_list");
                        self.get("envs", "envs");
                        self.get("catalog", "catalog");
                        self.get("permission", "overview");
                        self.get("jobs", "jobs");
                        self.get("mobile", "mobile");
                        self.get("windows11-host", "windows11-host");
                        self.get("cpu-options", "cpu-options");
                        self.get("runtime", "runtime");
                    }
                    Err(message) => self.connect_error = Some(message),
                },
                Event::Done { key, result } => {
                    self.busy_end(&key);
                    if let Some(id) = key.strip_prefix("network:") {
                        self.network.received.insert(id.to_string(), std::time::Instant::now());
                    }
                    if let Some(id) = key.strip_prefix("network-set:")
                        .or_else(|| key.strip_prefix("capture-start:"))
                        .or_else(|| key.strip_prefix("capture-stop:"))
                        .or_else(|| key.strip_prefix("capture-delete-many:"))
                        .or_else(|| key.strip_prefix("capture-delete:")) {
                        let id = id.to_string();
                        self.refresh_network(&id);
                        self.get("envs", "envs");
                    }
                    match result {
                        Ok(mut value) => {
                            match key.as_str() {
                                "setup-plan" => {
                                    self.get("jobs", "jobs");
                                    self.setup_selected = value
                                        .get("steps")
                                        .and_then(|v| v.as_array())
                                        .into_iter()
                                        .flatten()
                                        .filter(|v| v["state"] == "install")
                                        .filter_map(|v| v["id"].as_str().map(String::from))
                                        .collect();
                                    self.setup_confirm = false;
                                }
                                "install-start" | "setup-start" | "host-start"
                                | "android-start" | "desktop-start" => {
                                    if value.get("isError").and_then(|v| v.as_bool()) != Some(true)
                                    {
                                        self.jobs_active = true;
                                    }
                                }
                                "jobs" => {
                                    let was_active = self.jobs_active;
                                    self.jobs_active = value["setup"]["status"] == "running"
                                        || value["install"]["status"] == "running"
                                        || value["host"]["status"] == "running"
                                        || value["android"]["status"] == "running"
                                        || value["desktop"]["status"] == "running";
                                    if was_active && !self.jobs_active {
                                        self.get("backends", "backend_list");
                                        self.get("envs", "envs");
                                        self.get("mobile", "mobile");
                                        self.get("windows11-host", "windows11-host");
                        self.get("cpu-options", "cpu-options");
                        self.get("runtime", "runtime");
                                        if self.page == Page::Setup {
                                            self.get("setup-plan", "setup-plan");
                                        }
                                    }
                                }
                                "create" => {
                                    self.create_note = Some(summarize_create(&value));
                                }
                                "mobile" => self.mobile.receive_inventory(&value),
                                "mobile-config" => {
                                    self.get("mobile", "mobile");
                                    self.get("backends", "backend_list");
                                }
                                "device-screenshot" => {
                                    if value["isError"] != true {
                                        if let Err(error) = self.mobile.receive_screenshot(&value) {
                                            value =
                                                serde_json::json!({"isError":true,"error":error});
                                        }
                                        if let Some(object) = value.as_object_mut() {
                                            object.remove("data");
                                        }
                                    }
                                }
                                "runtime" => { self.runtime_received = Some(std::time::Instant::now()); }
                                "exec" => {
                                    self.exec_out = format_result_text(&value);
                                }
                                "snap" => {
                                    self.snap_out =
                                        serde_json::to_string_pretty(&value).unwrap_or_default();
                                }
                                "settings-op" => {
                                    self.settings_out = String::new();
                                    if let Some(output) =
                                        value.get("output").and_then(|v| v.as_str())
                                    {
                                        self.settings_out = output.to_string();
                                    } else if let Some(error) =
                                        value.get("error").and_then(|v| v.as_str())
                                    {
                                        self.settings_out = error.to_string();
                                    }
                                }
                                _ => {}
                            }
                            self.results.insert(key, value);
                        }
                        Err(message) => {
                            if key == "runtime" { self.runtime_received = None; }
                            self.results.insert(
                                key,
                                serde_json::json!({ "isError": true, "error": message }),
                            );
                        }
                    }
                }
            }
        }
    }
}

impl App {
    fn draw_sidebar(&mut self, ctx: &egui::Context) {
        let p = appearance::palette(self.preferences.dark);
        egui::SidePanel::left("sidebar")
            .resizable(false)
            .exact_width(appearance::SIDEBAR_WIDTH)
            .show_separator_line(false)
            .frame(Frame::none().fill(p.sidebar)
                .inner_margin(Margin{left:12.0,right:12.0,top:0.0,bottom:12.0}))
            .show(ctx,|ui|{
                Frame::none().inner_margin(Margin::symmetric(12.0,0.0)).show(ui,|ui|{
                    ui.add(egui::Label::new(RichText::new("AgentOS / 你的独立电脑").size(appearance::SMALL).color(p.faint)).truncate()).on_hover_text("AgentOS / 你的独立电脑");
                });
                ui.add_space(16.0);
                let width=ui.available_width();
                for (page,label) in [(Page::Overview,"我的电脑"),(Page::Create,"安装系统"),(Page::Setup,"环境准备"),(Page::Settings,"设置")] {
                    let selected=self.page==page;
                    let text=RichText::new(label).size(14.0).strong().color(if selected{p.text}else{p.muted});
                    if ui.add_sized([width,36.0],egui::SelectableLabel::new(selected,text)).clicked() {
                        self.page=page;
                        match page {
                            Page::Overview=>self.get("backends","backend_list"),
                            Page::Create=>{self.get("catalog","catalog");self.get("mobile","mobile");self.get("windows11-host","windows11-host");},
                            Page::Setup=>self.get("setup-plan","setup-plan"),
                            Page::Settings=>self.get("settings","settings"),
                        }
                    }
                    ui.add_space(2.0);
                }
            });
    }
}

impl eframe::App for App {
    fn clear_color(&self,visuals:&egui::Visuals)->[f32;4]{
        // Fractional DPI can expose a subpixel between adjacent panel fills.
        appearance::palette(visuals.dark_mode).sidebar.to_normalized_gamma_f32()
    }

    fn update(&mut self, ctx: &egui::Context, _frame: &mut eframe::Frame) {
        let p = appearance::palette(self.preferences.dark);
        self.handle_events();

        window_chrome::show(ctx);
        self.draw_sidebar(ctx);

        egui::CentralPanel::default()
            .frame(
                Frame::none()
                    .fill(p.bg)
                    .rounding(Rounding::same(20.0))
                    .inner_margin(Margin::symmetric(appearance::PAGE_INSET, 18.0)),
            )
            .show(ctx, |ui| {
                if let Some(error) = self.connect_error.clone() {
                    ui.vertical_centered(|ui| {
                        ui.add_space(120.0);
                        ui.label(
                            RichText::new("无法连接 AgentOS 引擎")
                                .size(20.0)
                                .strong()
                                .color(p.error),
                        );
                        ui.add_space(8.0);
                        ui.label(RichText::new(error).size(appearance::DESCRIPTION).color(p.muted));
                        ui.add_space(16.0);
                        if ui.button(RichText::new("重试连接").color(p.text)).clicked() {
                            self.connect_error = None;
                            let tx = self.tx.clone();
                            std::thread::spawn(move || {
                                let _ = tx.send(Event::Connected(api::connect_or_start()));
                            });
                        }
                    });
                    return;
                }
                let Some(_engine) = self.engine.clone() else {
                    ui.vertical_centered(|ui| {
                        ui.add_space(140.0);
                        ui.add(egui::Spinner::new().size(26.0));
                        ui.add_space(10.0);
                        ui.label(RichText::new("正在连接你的电脑工作台…").color(p.muted));
                    });
                    return;
                };

                content_column(ui,|ui| {
                if let Some(error) = &self.picker_error {
                    ui.colored_label(p.error, error);
                    ui.add_space(8.0);
                }
                if let Some(error) = &self.preferences_error {
                    ui.colored_label(p.error, error);
                    ui.add_space(8.0);
                }
                match self.page {
                    Page::Overview => self.draw_overview(ui),
                    Page::Create => self.draw_create(ui),
                    Page::Setup => self.draw_setup(ui),
                    Page::Settings => self.draw_settings(ui),
                }
                });
            });

        if self.page == Page::Overview {
            self.refresh_envs_if_stale();
            if self.last_runtime_refresh.elapsed()>std::time::Duration::from_secs(2) && !self.busy.contains("runtime") {
                self.last_runtime_refresh=std::time::Instant::now();
                self.get("runtime","runtime");
            }
        }
        if (self.jobs_active || self.page == Page::Setup || self.page == Page::Create)
            && self.last_jobs_refresh.elapsed() > std::time::Duration::from_millis(1500)
        {
            self.last_jobs_refresh = std::time::Instant::now();
            self.get("jobs", "jobs");
        }
        self.draw_delete_confirmation(ctx);
        ctx.request_repaint_after(std::time::Duration::from_millis(500));
    }
}

// ── 页面：总览 ──────────────────────────────────────────────────────

impl App {
    fn draw_overview(&mut self, ui: &mut egui::Ui) {
        let p = colors(ui);
        appearance::page_header(ui,"我的电脑","我的电脑","给每项工作一台独立电脑。系统、终端和恢复点，都在这里。");
        control_row(ui,|ui| {
            if primary_button(ui, "＋ 安装一台电脑", true).clicked() {
                self.page = Page::Create;
            }
            if ui.button("检查 / 一键准备环境").clicked() {
                self.page = Page::Setup;
                self.get("setup-plan", "setup-plan");
            }
        });
        ui.add_space(12.0);

        egui::ScrollArea::vertical().id_source("overview-scroll").auto_shrink([false,false]).show(ui,|ui|{
        // Keep backend cards, permissions and environments in the same scroll
        // viewport so the minimum window never strands the environment list.
        // 三后端卡片
        let backends = self.results.get("backends").cloned();
        ui.columns(3, |columns| {
            for (index, (name, title)) in [
                ("wsl", "WSL2 · 完整 Linux"),
                ("docker", "Docker · 轻量容器"),
                ("qemu", "QEMU · 完整虚拟机"),
            ]
            .iter()
            .enumerate()
            {
                columns[index].vertical(|ui| {
                    card(ui, p.panel, |ui| {
                        ui.set_min_height(92.0);
                        ui.horizontal(|ui| {
                            ui.label(RichText::new(*title).size(appearance::BODY).strong().color(p.text));
                        });
                        match &backends {
                            Some(value) => {
                                let info = value.get(*name).cloned().unwrap_or_default();
                                let available = info
                                    .get("available")
                                    .and_then(|v| v.as_bool())
                                    .unwrap_or(false);
                                ui.add_space(4.0);
                                badge(
                                    ui,
                                    if available { "可用" } else { "未就绪" },
                                    if available { p.ok } else { p.error },
                                );
                                ui.add_space(4.0);
                                let note = if available {
                                    info.get("version")
                                        .and_then(|v| v.as_str())
                                        .unwrap_or("")
                                        .to_string()
                                } else {
                                    info.get("reason")
                                        .and_then(|v| v.as_str())
                                        .unwrap_or("")
                                        .to_string()
                                };
                                ui.add(egui::Label::new(RichText::new(&note).size(appearance::SMALL).color(p.muted)).truncate()).on_hover_text(note);
                            }
                            None => {
                                ui.add_space(4.0);
                                ui.add(egui::Spinner::new().size(14.0));
                            }
                        }
                    });
                });
            }
        });
        ui.add_space(14.0);

        if !self.can_manage() {
            self.draw_permission(ui);
            ui.add_space(10.0);
        }
        for key in ["start", "stop", "delete", "eject-iso", "network-mode"] {
            if let Some(value) = self.results.get(key) {
                if value["isError"] == true {
                    ui.colored_label(p.error, value["error"].as_str().unwrap_or("操作未完成"));
                }
            }
        }

        ui.label(RichText::new("环境").size(appearance::SECTION).strong().color(p.text));
        ui.add_space(8.0);
        self.draw_job(ui, "desktop");
        if let Some(error) = self.results.get("desktop-start").and_then(|v| v["error"].as_str()) {
            ui.colored_label(p.error, error);
        }
        if let Some(result) = self.results.get("desktop") {
            if let Some(error) = result.get("error").and_then(|v| v.as_str()) {
                ui.colored_label(p.error, error);
            } else if let Some(message) = result.get("message").and_then(|v| v.as_str()) {
                ui.label(RichText::new(message).size(appearance::DESCRIPTION).color(p.muted));
            }
        }
        if let Some(warning) = self.results.get("start").and_then(|v| v.get("result")).and_then(|v| v.get("displayWarning")).and_then(|v| v.as_str()) {
            ui.colored_label(p.error, warning);
        }

        let envs = self
            .results
            .get("envs")
            .cloned()
            .unwrap_or(serde_json::json!({ "environments": [] }));
        let environments = envs
            .get("environments")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        let selected = self.selected_env.clone();

            if environments.is_empty() && !self.busy.contains("envs") {
                card(ui, p.panel, |ui| {
                    ui.label(RichText::new("还没有环境").strong().color(p.text));
                    ui.label(RichText::new("先到「环境准备」补齐后端，再选择一个系统。默认推荐 Ubuntu 完整虚拟机。").size(appearance::DESCRIPTION).color(p.muted));
                });
            }
            for env in &environments {
                let id = env.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let backend = env.get("backend").and_then(|v| v.as_str()).unwrap_or("");
                let image = env.get("image").or_else(|| env.get("distro")).and_then(|v| v.as_str()).unwrap_or("");
                let live = env.get("liveStatus").and_then(|v| v.as_str()).unwrap_or("unknown");
                let (zh, color) = match live {
                    "running" => ("运行中", p.ok),
                    "stopped" | "created" | "new" | "exited" => ("已停止", p.muted),
                    "missing" => ("丢失", p.error),
                    _ => ("状态待确认", p.muted),
                };
                let is_selected = selected.as_deref() == Some(id.as_str());
                card(ui, if is_selected { p.selected } else { p.panel }, |ui| {
                    ui.horizontal(|ui| {
                        ui.label(RichText::new(id.clone()).size(appearance::BODY).strong().color(p.accent_text).monospace());
                        badge(ui, zh, color);
                        ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                            ui.label(RichText::new(backend.to_string()).size(appearance::SMALL).color(p.faint));
                        });
                    });
                    ui.label(RichText::new(format!("{image} · {backend}")).size(appearance::SMALL).color(p.muted));
                    let fresh=self.runtime_received.is_some_and(|t|t.elapsed()<std::time::Duration::from_secs(10));
                    let sample=if fresh {self.results.get("runtime").and_then(|v|v["environments"].as_array()).and_then(|v|v.iter().find(|v|v["id"].as_str()==Some(&id))).cloned().unwrap_or(serde_json::Value::Null)}else{serde_json::Value::Null};
                    ui.horizontal_wrapped(|ui| {
                        for label in resources::usage_labels(&sample,&env) { ui.label(RichText::new(label).size(appearance::SMALL).color(p.muted)); }
                        match sample["guestState"].as_str() { Some("suspended")=>{badge(ui,"系统睡眠",p.muted);},Some("paused")=>{badge(ui,"已暂停",p.muted);},_=>{} }
                    });
                    ui.label(RichText::new("约每 2 秒采样 · 内存为该虚拟机进程的宿主驻留量").size(appearance::SMALL).color(p.faint)).on_hover_text("CPU 按分配的虚拟核数归一化，包含设备模拟开销；无法采样时不显示为 0。客户机内部已用内存需另行读取。");
                    if !fresh { ui.label(RichText::new("正在获取最新占用，旧采样不再显示。").size(appearance::SMALL).color(p.muted)); }
                    if sample["state"]=="unknown" { ui.label(RichText::new("当前占用暂不可用").size(appearance::SMALL).color(p.muted)).on_hover_text(sample["limitations"].as_array().map(|rows|rows.iter().filter_map(|v|v.as_str()).collect::<Vec<_>>().join("\n")).unwrap_or_default()); }
                    if let Some(warning)=env["cpuPolicyWarning"].as_str() { ui.colored_label(p.error,warning); }
                    ui.add_space(6.0);
                    control_row(ui,|ui| {
                        if ui.button(RichText::new("详情").color(p.accent_text)).clicked() {
                            let next = if is_selected { None } else { Some(id.clone()) };
                            self.select_environment(next);
                            self.exec_out.clear();
                        }
                        if live != "running" && ui.add_enabled(!self.jobs_active && self.can_manage(), egui::Button::new("启动")).clicked() {
                            self.call_tool("start", "agentos_env_start", serde_json::json!({ "id": id }));
                        }
                        if live == "running" && ui.add_enabled(!self.jobs_active && self.can_manage(), egui::Button::new("停止")).clicked() {
                            self.call_tool("stop", "agentos_env_stop", serde_json::json!({ "id": id }));
                        }
                        let standard_windows = backend == "qemu" && (env["runtime"].as_str() == Some("wsl-standard") || image == "qemu-windows-11-eval");
                        if env["windowsInstallState"] == "prepared" && ui.add_enabled(!self.jobs_active && !self.busy.contains("install-start") && self.can_manage(),egui::Button::new("继续自动配置")).on_hover_text("使用这台电脑现有的系统盘继续检查，不重新分区").clicked() {
                            let body=serde_json::json!({"id":id,"confirm":true});
                            self.spawn_call("install-start", move |engine| api::post(engine,"windows-install-resume",&body));
                            self.page=Page::Create;
                        }
                        if env["windowsInstallState"] == "ready" { badge(ui,"自动配置完成",p.ok); }
                        if live == "running" && standard_windows && ui.add_enabled(!self.jobs_active && !self.busy.contains("desktop") && self.can_manage(), egui::Button::new("打开桌面 · TigerVNC")).on_hover_text("关闭桌面窗口后可重新连接，不会重启 Windows").clicked() {
                            let body = serde_json::json!({"id": id});
                            self.spawn_call("desktop", move |engine| api::post(engine, "windows11-desktop", &body));
                        }
                        let linux_cloud = backend == "qemu" && env["kind"] == "cloud" && linux::supported(image);
                        if linux_cloud {
                            let ready = env["linuxDesktop"] == "xfce" && env["desktopState"] == "ready";
                            if ready {
                                if live == "running" && ui.add_enabled(!self.jobs_active && !self.busy.contains("desktop") && self.can_manage(), egui::Button::new("打开桌面 · TigerVNC")).clicked() {
                                    let body=serde_json::json!({"id":id});
                                    self.spawn_call("desktop", move |engine| api::post(engine,"linux-desktop-open",&body));
                                }
                                badge(ui,"Xfce · 高清桌面",p.ok);
                            } else if ui.add_enabled(!self.jobs_active && !self.busy.contains("desktop-start") && self.can_manage(), egui::Button::new("安装图形桌面")).on_hover_text("安装 Xfce、浏览器和中文字体，启用 NAT 联网；必要时正常重启这台 Linux，请先保存文件").clicked() {
                                let body=serde_json::json!({"id":id,"confirm":true});
                                self.spawn_call("desktop-start",move |engine| api::post(engine,"linux-desktop-prepare",&body));
                            }
                        }
                        if ui.add_enabled(!self.jobs_active && self.can_manage(), egui::Button::new(RichText::new("删除").color(p.error))).clicked() {
                            self.pending_delete = Some(id.clone());
                            self.delete_confirmation.clear();
                        }
                        if self.busy.contains("start") || self.busy.contains("stop") || self.busy.contains("delete") {
                            ui.add(egui::Spinner::new().size(12.0));
                        }
                    });
                    if backend == "qemu" && linux::supported(image) && env["desktopState"] != "ready" {
                        ui.label(RichText::new("图形桌面：需下载软件并启用 NAT，可能正常重启此 Linux；请先保存文件。").size(appearance::SMALL).color(p.muted));
                    }

                    // 选中环境 → 二级详情（命令 / 快照 / 日志）
                    if is_selected {
                        ui.add_space(8.0);
                        egui::Grid::new(format!("kv-{id}")).num_columns(2).spacing([12.0, 3.0]).show(ui, |ui| {
                            ui.label(RichText::new("镜像/发行版").size(appearance::SMALL).color(p.faint));
                            ui.label(RichText::new(image.to_string()).size(appearance::SMALL).color(p.text));
                            ui.end_row();
                            ui.label(RichText::new("创建时间").size(appearance::SMALL).color(p.faint));
                            ui.label(RichText::new(env.get("createdAt").and_then(|v| v.as_str()).unwrap_or("—").to_string()).size(appearance::SMALL).color(p.text));
                            ui.end_row();
                            ui.label(RichText::new("SSH 端口").size(appearance::SMALL).color(p.faint));
                            ui.label(RichText::new(env.get("sshPort").map(|v| v.to_string()).unwrap_or_else(|| "—".into())).size(appearance::SMALL).color(p.text));
                            ui.end_row();
                        });
                        ui.add_space(8.0);
                        ui.separator();
                        if backend == "android" || backend == "ios" { self.draw_mobile_device(ui, &id, backend); if backend == "ios" { return; } }
                        if let Some(location) = env["installation"].as_str() {
                            ui.label(RichText::new("安装位置").size(appearance::DESCRIPTION).color(p.muted));
                            ui.add(egui::Label::new(RichText::new(location).size(appearance::DESCRIPTION).color(p.text)).wrap());
                            ui.add_space(8.0);
                        }
                        ui.label(RichText::new(if backend == "android" { "Android shell（设备 shell 用户）" } else { "root 命令（环境内无限制）" }).size(appearance::SMALL).color(p.muted));
                        ui.horizontal(|ui| {
                            let width=(ui.available_width()-76.0-ui.spacing().item_spacing.x).max(40.0);
                            let response = ui.add_sized(
                                [width,appearance::CONTROL_HEIGHT],
                                appearance::text_edit(&mut self.cmd_buf)
                                    .hint_text("例如：uname -a && whoami")
                                    .desired_width(f32::INFINITY),
                            );
                            let run_clicked = ui.add_sized([76.0,appearance::CONTROL_HEIGHT],egui::Button::new(RichText::new("执行").color(p.text))).clicked();
                            if run_clicked || (response.lost_focus() && ui.input(|i| i.key_pressed(egui::Key::Enter))) {
                                let command = self.cmd_buf.trim().to_string();
                                if !command.is_empty() {
                                    self.exec_out = "执行中…".into();
                                    self.call_tool("exec", "agentos_exec", serde_json::json!({ "id": id, "command": command }));
                                }
                            }
                        });
                        console_box(ui, (&id,"exec"), &self.exec_out, 110.0);

                        ui.add_space(4.0);
                        ui.horizontal(|ui| {
                            ui.label(RichText::new("快照").size(appearance::SMALL).color(p.muted));
                            ui.add(appearance::text_edit(&mut self.snap_label).desired_width(90.0));
                            if ui.button("创建").clicked() {
                                let label = self.snap_label.clone();
                                self.call_tool("snap", "agentos_snapshot", serde_json::json!({ "id": id, "action": "create", "label": label }));
                            }
                            if ui.button("列表").clicked() {
                                self.call_tool("snap", "agentos_snapshot", serde_json::json!({ "id": id, "action": "list" }));
                            }
                            if backend == "qemu" && ui.button("启动日志").clicked() {
                                self.call_tool("snap", "agentos_env_logs", serde_json::json!({ "id": id }));
                            }
                        });
                        console_box(ui, (&id,"snap"), &self.snap_out, 90.0);

                        if backend == "qemu" { self.draw_network(ui, &id, env); }

                        // guided 环境（用户自装 OS）：装机完成后登记 SSH 端口
                        if backend == "qemu" && env.get("kind").and_then(|v| v.as_str()) == Some("guided") {
                            ui.add_space(4.0);
                            if env["installationMediaAttached"] == false {
                                ui.colored_label(p.ok, "安装盘已弹出 · 下次启动从系统盘继续");
                            } else {
                                ui.label(RichText::new("系统安装完成后弹出 ISO，防止再次进入安装程序。原 ISO 文件会保留。").size(appearance::DESCRIPTION).color(p.muted));
                                if ui.add_enabled(self.can_manage() && !self.jobs_active && !self.busy.contains("eject-iso"), egui::Button::new("安装已完成 · 弹出安装盘")).clicked() {
                                    self.call_tool("eject-iso", "agentos_env_eject_iso", serde_json::json!({"id":id,"confirm":true}));
                                }
                            }
                            ui.horizontal(|ui| {
                                ui.label(RichText::new("引导式环境 Attach：装好 OS 并启用 OpenSSH 后，登记 start 返回的 sshPort").size(appearance::SMALL).color(p.warn));
                            });
                            ui.horizontal(|ui| {
                                ui.add(appearance::text_edit(&mut self.attach_port).hint_text("如 45678").desired_width(90.0));
                                if ui.button(RichText::new("Attach").color(p.accent_text)).clicked() {
                                    if let Ok(port) = self.attach_port.trim().parse::<u64>() {
                                        self.call_tool("snap", "agentos_env_attach", serde_json::json!({ "id": id, "sshPort": port }));
                                    }
                                }
                            });
                        }
                    }
                });
                ui.add_space(8.0);
            }
        });
    }
}

// ── 页面：新建环境 ──────────────────────────────────────────────────

impl App {
    fn draw_create(&mut self, ui: &mut egui::Ui) {
        let p = colors(ui);
        appearance::page_header(ui,"安装系统","下一台电脑，从这里开始","选择系统，自动完成下载校验、创建磁盘、启动和连接检查。");
        egui::ScrollArea::vertical().id_source("create-scroll").show(ui, |ui| {
            control_row(ui,|ui| {
                badge(ui, "01  准备环境", p.muted); badge(ui, "02  选择系统", p.accent_text); badge(ui, "03  安装与使用", p.muted);
            });
            ui.add_space(16.0);
            control_row(ui,|ui| {
                for (backend, title) in [("qemu", "完整虚拟机"), ("docker", "轻量容器"), ("android", "Android"), ("ios", "iOS · Mac 接入")] {
                    if ui.selectable_label(self.wizard_backend == backend, RichText::new(title).size(appearance::BODY)).clicked() {
                        self.wizard_backend = backend.into();
                        self.selected_entry = Some(match backend { "qemu" => "qemu-ubuntu-24.04", "docker" => "docker-ubuntu-24.04", "android" => "android-api35", _ => "ios-simulator" }.into());
                        if backend == "android" || backend == "ios" { self.get("mobile", "mobile"); }
                        self.install_confirm = false;
                        self.opt_mem = "2048".into(); self.opt_disk = "20".into();
                        self.opt_cpus="2".into();self.opt_cpu_preference="auto".into();
                    }
                }
            });
            ui.add_space(12.0);
            if self.wizard_backend == "android" || self.wizard_backend == "ios" {
                if self.wizard_backend=="android" {self.draw_resources(ui,false);}else{ui.label(RichText::new("iOS Simulator 的 CPU 与内存由远程 Mac 管理，无法独立设置配额。").size(appearance::SMALL).color(p.muted));}
                self.draw_mobile_create(ui); return;
            }
            let available = self.results.get("backends").and_then(|v| v.get(&self.wizard_backend))
                .and_then(|v| v.get("available")).and_then(|v| v.as_bool()).unwrap_or(false);
            if !available {
                card(ui, p.selected, |ui| {
                    ui.label(RichText::new("先准备运行环境").strong().color(p.text));
                    ui.label(RichText::new("所选后端还未通过检测。已安装时重新检测，缺少组件时一键准备。").color(p.muted));
                    if ui.button("前往环境准备").clicked() { self.page = Page::Setup; self.get("setup-plan", "setup-plan"); }
                });
                ui.add_space(8.0);
            }
            let entries = self.results.get("catalog").and_then(|v| v["entries"].as_array()).cloned().unwrap_or_default();
            let entries: Vec<_> = entries.into_iter().filter(|e| e["backend"].as_str() == Some(&self.wizard_backend))
                .filter(|e| self.show_all_systems || e["id"].as_str().map(|id| id.contains("ubuntu-24.04") || id.contains("debian-12")).unwrap_or(false)).collect();
            let columns_count = if ui.available_width() < 650.0 { 1 } else { 2 };
            ui.columns(columns_count, |columns| {
                for (index, entry) in entries.iter().enumerate() {
                    let id = entry["id"].as_str().unwrap_or("");
                    let selected = self.selected_entry.as_deref() == Some(id);
                    let guided = entry["kind"] == "guided";
                    let column = &mut columns[index % columns_count];
                    let response = Frame::none().fill(if selected { p.selected } else { p.panel })
                        .rounding(Rounding::same(10.0))
                        .stroke(Stroke::new(if selected { 1.5_f32 } else { 1.0_f32 }, if selected { p.accent } else { p.line }))
                        .inner_margin(Margin::same(16.0)).show(column, |ui| {
                            ui.set_min_width(ui.available_width()); ui.set_min_height(78.0);
                            ui.horizontal(|ui| {
                                badge(ui, if guided { "WIN" } else { "LINUX" }, if guided { p.muted } else { p.accent_text });
                                if id.contains("ubuntu-24.04") { badge(ui, "推荐", p.ok); }
                                if selected { ui.label(RichText::new("已选择").color(p.accent_text).size(appearance::SMALL)); }
                            });
                            ui.add_space(8.0);
                            ui.label(RichText::new(entry["label"].as_str().unwrap_or("").split('（').next().unwrap_or("")).size(appearance::SECTION).strong().color(p.text));
                            ui.label(RichText::new(if guided { "自备官方 ISO · 图形化安装 · 实验支持" }
                                else if self.wizard_backend == "qemu" { "独立系统磁盘 · 自动安装 · SSH 连接" }
                                else { "轻量启动 · 默认断网 · 适合开发任务" }).size(appearance::SMALL).color(p.muted));
                        }).response;
                    if column.interact(response.rect, column.id().with(id), egui::Sense::click())
                        .on_hover_cursor(egui::CursorIcon::PointingHand).clicked() {
                        self.selected_entry = Some(id.into()); self.install_confirm = false;
                        self.opt_mem = if guided { "4096" } else { "2048" }.into();
                        self.opt_disk = if guided { "64" } else { "20" }.into();
                        self.opt_cpus=if guided {"4"}else{"2"}.into();self.opt_cpu_preference="auto".into();
                    }
                    column.add_space(10.0);
                }
            });
            if ui.button(if self.show_all_systems { "收起其他系统" } else { "Windows 与其他系统" }).clicked() {
                self.show_all_systems = !self.show_all_systems;
            }
            ui.add_space(12.0);
            let selected = entries.iter().find(|e| e["id"].as_str() == self.selected_entry.as_deref());
            let guided = selected.map(|e| e["kind"] == "guided").unwrap_or(false);
            let standard_required = selected.map(|entry| entry["os"] == "windows" && entry["arch"] == "x86_64").unwrap_or(false);
            let standard_ready = if standard_required { self.draw_standard_host(ui) } else { true };
            if guided && standard_required {
                card(ui,p.panel,|ui| {
                    if ui.checkbox(&mut self.opt_windows_automatic,"自动安装并连接 · 推荐").changed() { self.install_confirm=false; }
                    ui.label(RichText::new("自动安装 Windows、高清驱动和 AgentOS 连接，进入 agentos-lab 普通账户桌面；保留已有电脑。").size(appearance::DESCRIPTION).color(p.muted));
                    if self.opt_windows_automatic {
                        control_row(ui,|ui| {
                            ui.label("ISO 语言");
                            if ui.selectable_value(&mut self.opt_windows_locale,"zh-CN".into(),"简体中文").changed() { self.install_confirm=false; }
                            if ui.selectable_value(&mut self.opt_windows_locale,"en-US".into(),"English").changed() { self.install_confirm=false; }
                            ui.label("镜像序号");
                            if ui.add(appearance::text_edit(&mut self.opt_windows_index).desired_width(48.0)).changed() { self.install_confirm=false; }
                        });
                        ui.label(RichText::new("选择与 ISO 一致的语言；单版本评估镜像通常为序号 1。随机账户凭据在本机加密保存，无需输入命令或密码。").size(appearance::SMALL).color(p.faint));
                    }
                });
                ui.add_space(10.0);
            }
            if linux::requested(&self.wizard_backend, self.selected_entry.as_deref(), true) {
                card(ui, p.panel, |ui| {
                    ui.checkbox(&mut self.opt_linux_desktop, "安装 Xfce 图形桌面 · 推荐");
                    ui.label(RichText::new("文件管理器、浏览器、终端与中文字体；TigerVNC 高清显示。需联网下载软件，启用 NAT，可能重启此 Linux。").size(appearance::SMALL).color(p.muted));
                    ui.label(RichText::new("默认 2 GB 内存 / 20 GB 磁盘；取消勾选可仅安装命令环境。").size(appearance::SMALL).color(p.faint));
                });
                ui.add_space(10.0);
            }
            if self.wizard_backend == "qemu" {
                card(ui, p.panel, |ui| {
                    ui.label(RichText::new("文件与安装位置").size(appearance::SECTION).strong().color(p.text));
                    if guided {
                        ui.label(RichText::new("系统 ISO 文件").color(p.muted));
                        let (changed, browse) = path_row(ui, &mut self.opt_iso, "选择已下载的官方 ISO", !self.picker_busy);
                        if changed { self.install_confirm = false; }
                        if browse { self.pick_path("iso"); }
                        if let Some(url) = selected.and_then(|e| e.pointer("/source/instructionsUrl")).and_then(|v| v.as_str()) { ui.hyperlink_to("获取官方 ISO", url); }
                    ui.label(RichText::new("默认高清桌面与平滑鼠标；随安装介质预装签名驱动与连接组件，无需客户机联网。新装默认隔离，已有电脑保留原网络。").size(appearance::DESCRIPTION).color(p.accent_text));
                        ui.label(RichText::new(if standard_required && self.opt_windows_automatic { "安装过程会自动重启这台新电脑，完成后直接进入桌面；ISO 原文件保持原位。" } else { "在虚拟机窗口完成系统安装；远程命令功能需在系统内启用 OpenSSH。" }).size(appearance::DESCRIPTION).color(p.muted));
                    } else {
                        control_row(ui,|ui| {
                            if ui.selectable_value(&mut self.use_local_image, false, "自动下载官方镜像").changed() { self.install_confirm = false; }
                            if ui.selectable_value(&mut self.use_local_image, true, "选择本地云镜像").changed() { self.install_confirm = false; }
                        });
                        if self.use_local_image {
                            let (changed, browse) = path_row(ui, &mut self.opt_image, "选择与当前系统匹配的 .qcow2 或 .img", !self.picker_busy);
                            if changed { self.install_confirm = false; }
                            if browse { self.pick_path("image"); }
                            ui.label(RichText::new("复制后按当前官方清单校验，原文件保留；旧版本镜像可能无法通过校验。 ").size(appearance::DESCRIPTION).color(p.muted));
                        } else { ui.label(RichText::new("从官方源下载并校验，镜像保存在这台电脑的安装目录中。 ").size(appearance::DESCRIPTION).color(p.muted)); }
                    }
                    ui.add_space(8.0);
                    ui.label(RichText::new("安装文件夹").color(p.muted));
                    let (changed, browse) = path_row(ui, &mut self.opt_install_dir, "例如 D:\\AgentOS\\Computers", !self.picker_busy);
                    if changed { self.install_confirm = false; }
                    if browse { self.pick_path("install"); }
                    ui.label(RichText::new("在此位置创建独立子文件夹，保存系统磁盘、镜像、连接密钥与日志。 ").size(appearance::DESCRIPTION).color(p.faint));
                });
                ui.add_space(10.0);
            } else {
                ui.label(RichText::new("容器数据由 Docker Desktop 管理；可在其设置中调整磁盘位置。 ").size(appearance::DESCRIPTION).color(p.muted));
            }
            self.draw_resources(ui,standard_required);
            ui.add_space(12.0);
            self.draw_permission(ui);
            ui.add_space(8.0);
            ui.checkbox(&mut self.install_confirm, if guided && standard_required && self.opt_windows_automatic { "同意 Windows 许可；创建独立系统盘和本地账户，新装默认隔离网络，允许自动登录及已授权 agent 的虚拟机管理员控制" } else { "确认下载所选系统并创建独立环境；镜像和磁盘会占用本机空间" });
            let working = self.jobs_active || self.busy.contains("install-start");
            let can_manage = self.can_manage();
            ui.add_space(8.0);
            control_row(ui,|ui| {
                if primary_button(ui, if working { "正在安装…" } else { "安装并启动" },
                    selected.is_some() && available && standard_ready && can_manage && self.install_confirm && !working && (!guided || !self.opt_iso.trim().is_empty())
                    && (self.wizard_backend != "qemu" || (!self.opt_install_dir.trim().is_empty() && (guided || !self.use_local_image || !self.opt_image.trim().is_empty())))).clicked() {
                    self.create_env();
                }
            });
            ui.label(RichText::new(format!("{} MB 内存 · {} · 不共享宿主目录", self.opt_mem, if self.wizard_backend == "qemu" { format!("{} GB 磁盘", self.opt_disk) } else { "Docker 管理磁盘".into() })).size(12.0).color(p.faint));
            if let Some(error) = &self.preferences_error { ui.colored_label(p.error, error); }
            if let Some(value) = self.results.get("install-start") {
                if value["isError"] == true { ui.colored_label(p.error, value["error"].as_str().unwrap_or("无法开始安装")); }
            }
            ui.add_space(12.0);
            self.draw_job(ui, "install");
        });
    }

    fn create_env(&mut self) {
        if self.wizard_backend == "android" || self.wizard_backend == "ios" {
            let mut body = serde_json::json!({"catalogId":self.selected_entry,"confirm":true});
            if self.wizard_backend == "ios" {
                body["runtimeId"] = serde_json::json!(self.mobile.ios_runtime);
                body["deviceTypeId"] = serde_json::json!(self.mobile.ios_device);
            } else {
                body["systemImage"] = serde_json::json!(self.mobile.android_image);
                let (Ok(memory),Ok(cpus))=(self.opt_mem.trim().parse::<u64>(),self.opt_cpus.trim().parse::<u64>()) else {self.results.insert("install-start".into(),serde_json::json!({"isError":true,"error":"内存和 CPU 核数请输入正整数"}));return;};
                body["deviceType"] = serde_json::json!("pixel_6");
                body["installDir"] = serde_json::json!(self.opt_install_dir);
                body["memMb"] = serde_json::json!(memory);
                body["cpus"] = serde_json::json!(cpus);
            }
            self.spawn_call("install-start", move |engine| {
                api::post(engine, "install-system", &body)
            });
            return;
        }
        let (Ok(memory), Ok(disk),Ok(cpus)) = (
            self.opt_mem.trim().parse::<u64>(),
            self.opt_disk.trim().parse::<u64>(),
            self.opt_cpus.trim().parse::<u64>(),
        ) else {
            self.results.insert(
                "install-start".into(),
                serde_json::json!({"isError":true,"error":"内存、CPU 核数和磁盘请输入正整数"}),
            );
            return;
        };
        let mut body = serde_json::json!({ "catalogId": self.selected_entry, "memMb": memory,"cpus":cpus,"cpuPreference":self.opt_cpu_preference,"diskGb": disk, "confirm": true });
        if linux::requested(&self.wizard_backend, self.selected_entry.as_deref(), self.opt_linux_desktop) {
            body["desktop"] = serde_json::json!(true);
        }
        if self.wizard_backend == "qemu" {
            body["installDir"] = serde_json::json!(self.opt_install_dir.trim());
            let guided = self
                .results
                .get("catalog")
                .and_then(|v| v["entries"].as_array())
                .into_iter()
                .flatten()
                .any(|e| {
                    e["id"].as_str() == self.selected_entry.as_deref() && e["kind"] == "guided"
                });
            if guided {
                body["isoPath"] = serde_json::json!(self.opt_iso.trim());
                let windows=self.selected_entry.as_deref().map(|id|id.starts_with("qemu-windows-")).unwrap_or(false);
                if windows {
                    match windows_install::options(self.opt_windows_automatic,&self.opt_windows_index,&self.opt_windows_locale) {
                        Ok(options)=> { for (key,value) in options.as_object().unwrap() { body[key]=value.clone(); } },
                        Err(error)=> { self.results.insert("install-start".into(),serde_json::json!({"isError":true,"error":error})); return; }
                    }
                }
            } else if self.use_local_image {
                body["imagePath"] = serde_json::json!(self.opt_image.trim());
            }
        }
        self.spawn_call("install-start", move |engine| {
            api::post(engine, "install-system", &body)
        });
    }
}

impl App {
    fn draw_resources(&mut self,ui:&mut egui::Ui,standard_windows:bool) {
        let p=colors(ui);let topology=self.results.get("cpu-options").cloned().unwrap_or(serde_json::Value::Null);
        let native=self.wizard_backend=="qemu"&&!standard_windows;
        let hybrid=native&&topology["supported"]==true&&topology["hybrid"]==true;
        card(ui,p.panel,|ui| {
            ui.label(RichText::new("运行资源").size(appearance::SECTION).strong().color(p.text));
            control_row(ui,|ui| {
                ui.label("内存 MB");if ui.add(appearance::text_edit(&mut self.opt_mem).desired_width(84.0)).changed(){self.install_confirm=false;}
                ui.label("CPU 核数");if ui.add(appearance::text_edit(&mut self.opt_cpus).desired_width(64.0)).changed(){self.install_confirm=false;}
                if self.wizard_backend=="qemu" {ui.label("磁盘 GB");if ui.add(appearance::text_edit(&mut self.opt_disk).desired_width(72.0)).changed(){self.install_confirm=false;}}
            });
            control_row(ui,|ui| {
                ui.label("核心调度");
                if ui.selectable_value(&mut self.opt_cpu_preference,"auto".into(),"自动").changed(){self.install_confirm=false;}
                ui.add_enabled_ui(hybrid,|ui| {
                    if ui.selectable_value(&mut self.opt_cpu_preference,"performance".into(),"性能核偏好").changed(){self.install_confirm=false;}
                    if ui.selectable_value(&mut self.opt_cpu_preference,"efficiency".into(),"能效核偏好").changed(){self.install_confirm=false;}
                });
            });
            let note=if standard_windows {"Windows 标准运行时使用 WSL，无法逐台绑定宿主物理大小核；可设置 2–16 个虚拟 CPU，内存至少 4096 MB。"}
                else if hybrid {"使用所选核型的宿主调度池；这是调度偏好，不独占物理核心。CPU 核数仍指虚拟 CPU 数量。"}
                else {"此后端或宿主未提供可验证的大小核调度，使用自动模式。"};
            ui.label(RichText::new(note).size(appearance::SMALL).color(p.muted));
        });
        ui.add_space(10.0);
    }
}

// ── 页面：设置 ──────────────────────────────────────────────────────

impl App {
    fn draw_settings(&mut self, ui: &mut egui::Ui) {
        let p = colors(ui);
        appearance::page_header(ui,"设置","让工作台更合你习惯","选择外观与默认安装位置，管理应用连接。");
        egui::ScrollArea::vertical()
            .id_source("settings-scroll")
            .auto_shrink([false, false])
            .show(ui, |ui| {
                card(ui, p.panel, |ui| {
                    ui.label(RichText::new("外观").size(appearance::SECTION).strong());
                    ui.label(
                        RichText::new("主题立即生效，下次打开时保持你的选择。")
                            .size(appearance::DESCRIPTION)
                            .color(p.muted),
                    );
                    ui.add_space(4.0);
                    self.draw_theme_switch(ui);
                });
                ui.add_space(10.0);
                card(ui, p.panel, |ui| {
                    ui.label(RichText::new("默认安装位置").size(appearance::SECTION).strong());
                    ui.label(
                        RichText::new("以后新建的完整虚拟机使用此位置；安装时仍可为单台电脑更改。")
                            .size(appearance::DESCRIPTION)
                            .color(p.muted),
                    );
                    let fallback = api::data_home()
                        .join("computers")
                        .to_string_lossy()
                        .into_owned();
                    let (_, browse) = path_row(
                        ui,
                        &mut self.default_install_dir_input,
                        &fallback,
                        !self.picker_busy,
                    );
                    if browse {
                        self.pick_path("default");
                    }
                    control_row(ui,|ui| {
                        if ui.button("保存默认位置").clicked() {
                            let value = self.default_install_dir_input.trim().to_string();
                            if !value.is_empty() && !std::path::Path::new(&value).is_absolute() {
                                self.preferences_error = Some(
                                    "请输入完整文件夹路径，例如 D:\\AgentOS\\Computers".into(),
                                );
                            } else {
                                self.preferences.default_install_dir = value.clone();
                                self.save_preferences();
                                self.opt_install_dir = if value.is_empty() {
                                    fallback.clone()
                                } else {
                                    value
                                };
                                self.install_confirm = false;
                            }
                        }
                        if ui.button("恢复默认").clicked() {
                            self.preferences.default_install_dir.clear();
                            self.default_install_dir_input = fallback.clone();
                            self.opt_install_dir = fallback.clone();
                            self.save_preferences();
                            self.install_confirm = false;
                        }
                    });
                    ui.label(
                        RichText::new(
                            "已有电脑保留原位置。Docker 存储位置在 Docker Desktop 中管理。",
                        )
                        .size(appearance::DESCRIPTION)
                        .color(p.faint),
                    );
                });
                if let Some(error) = &self.preferences_error {
                    ui.colored_label(p.error, error);
                }
                ui.add_space(10.0);
                let settings = self.results.get("settings").cloned().unwrap_or_default();
                card(ui, p.panel, |ui| {
                    ui.label(RichText::new("数据与版本").size(appearance::SECTION).strong());
                    egui::Grid::new("settings-kv")
                        .num_columns(2)
                        .spacing([22.0, 10.0])
                        .show(ui, |ui| {
                            for (label, key) in [
                                ("插件版本", "version"),
                                ("宿主平台", "platform"),
                                ("配置目录", "home"),
                            ] {
                                ui.label(RichText::new(label).color(p.muted));
                                ui.add(
                                    egui::Label::new(
                                        RichText::new(
                                            settings[key].as_str().unwrap_or("正在读取…"),
                                        )
                                        .color(p.text),
                                    )
                                    .wrap(),
                                );
                                ui.end_row();
                            }
                        });
                    ui.add_space(6.0);
                    if ui.button("打开配置目录").clicked() {
                        self.spawn_call("open-home", |engine| {
                            api::post(engine, "open-home", &serde_json::json!({}))
                        });
                    }
                });
                ui.add_space(10.0);
                card(ui, p.panel, |ui| {
                    egui::CollapsingHeader::new(RichText::new("MCP 应用连接").size(appearance::SECTION).strong())
                        .default_open(false)
                        .show(ui, |ui| {
                            ui.label(
                                RichText::new("注册后，重启对应的 Agent 应用以加载工具。")
                                    .size(appearance::DESCRIPTION)
                                    .color(p.muted),
                            );
                            let registrations =
                                settings.get("registrations").cloned().unwrap_or_default();
                            for (key, title) in [
                                ("dsh", "CetaMesh Desktop（DSH）"),
                                ("claude", "Claude Desktop"),
                                ("codex", "Codex CLI"),
                            ] {
                                ui.add_space(8.0);
                                let info = &registrations[key];
                                let registered = info["registered"].as_bool().unwrap_or(false);
                                control_row(ui,|ui| {
                                    ui.label(RichText::new(title).strong());
                                    badge(
                                        ui,
                                        if registered { "已连接" } else { "未连接" },
                                        if registered { p.ok } else { p.muted },
                                    );
                                    if ui
                                        .add_enabled(
                                            !self.busy.contains("settings-op"),
                                            egui::Button::new(if registered {
                                                "更新注册"
                                            } else {
                                                "注册"
                                            }),
                                        )
                                        .clicked()
                                    {
                                        self.post_install(key, "install");
                                    }
                                    if registered && ui.button("卸载").clicked() {
                                        self.post_install(key, "uninstall");
                                    }
                                });
                                if let Some(file) = info["file"].as_str() {
                                    ui.add(
                                        egui::Label::new(
                                            RichText::new(file).size(appearance::SMALL).color(p.faint),
                                        )
                                        .wrap(),
                                    );
                                }
                                ui.add_space(6.0);
                                ui.separator();
                            }
                            ui.label(
                                RichText::new("写入前自动备份，仅修改 AgentOS 注册条目。")
                                    .size(appearance::DESCRIPTION)
                                    .color(p.muted),
                            );
                            if self.busy.contains("settings-op") {
                                ui.add(egui::Spinner::new().size(16.0));
                            }
                            if !self.settings_out.is_empty() {
                                console_box(ui, "registration-output", &self.settings_out, 110.0);
                            }
                        });
                });
            });
    }

    fn post_install(&mut self, target: &str, action: &str) {
        self.settings_out.clear();
        let body = serde_json::json!({ "target": target, "action": action });
        self.spawn_call("settings-op", move |engine| {
            api::post(engine, "install-target", &body)
        });
    }
}

// ── 小部件 ──────────────────────────────────────────────────────────

fn path_row(ui: &mut egui::Ui, value: &mut String, hint: &str, can_browse: bool) -> (bool, bool) {
    let mut changed = false;
    let mut browse = false;
    ui.horizontal(|ui| {
        let width = (ui.available_width() - 76.0-ui.spacing().item_spacing.x).max(40.0);
        changed = ui
            .add_sized(
                [width,appearance::CONTROL_HEIGHT],
                appearance::text_edit(value).hint_text(hint).desired_width(f32::INFINITY),
            )
            .changed();
        browse = ui
            .add_enabled(can_browse, egui::Button::new("浏览…").min_size(egui::vec2(76.0,appearance::CONTROL_HEIGHT)))
            .clicked();
    });
    (changed, browse)
}

fn card(ui: &mut egui::Ui, fill: Color32, add: impl FnOnce(&mut egui::Ui)) {
    let p = colors(ui);
    Frame::none()
        .fill(fill)
        .rounding(Rounding::same(10.0))
        .stroke(Stroke::new(1.0_f32, p.line))
        .inner_margin(Margin::symmetric(16.0, 14.0))
        .show(ui, |ui| {
            ui.set_min_width(ui.available_width());
            add(ui);
        });
    ui.add_space(2.0);
}

fn content_column<R>(ui: &mut egui::Ui, add: impl FnOnce(&mut egui::Ui)->R) -> R {
    let available=ui.available_rect_before_wrap();
    let width=available.width().clamp(0.0,appearance::CONTENT_MAX);
    let rect=egui::Rect::from_min_size(egui::pos2(available.center().x-width/2.0,available.top()),egui::vec2(width,available.height().max(0.0)));
    ui.allocate_ui_at_rect(rect,add).inner
}

// Wrap complete controls, rather than letting Label insert a paragraph into a control row.
fn control_row<R>(ui: &mut egui::Ui, add: impl FnOnce(&mut egui::Ui)->R) -> egui::InnerResponse<R> {
    ui.horizontal_wrapped(|ui| {
        ui.style_mut().wrap_mode=Some(egui::TextWrapMode::Extend);
        add(ui)
    })
}

fn badge(ui: &mut egui::Ui, text: &str, color: Color32) {
    badge_min_width(ui,text,color,0.0);
}

fn badge_min_width(ui: &mut egui::Ui, text: &str, color: Color32, min_width:f32) {
    let galley =
        ui.painter()
            .layout_no_wrap(text.to_string(), egui::FontId::proportional(appearance::SMALL), color);
    let size=galley.size()+egui::vec2(16.0,8.0);
    let (rect, _) = ui.allocate_exact_size(egui::vec2(size.x.max(min_width),size.y), egui::Sense::hover());
    ui.painter().rect(
        rect,
        Rounding::same(7.0),
        Color32::from_rgba_unmultiplied(color.r(), color.g(), color.b(), 20),
        Stroke::new(
            0.8_f32,
            Color32::from_rgba_unmultiplied(color.r(), color.g(), color.b(), 65),
        ),
    );
    ui.painter()
        .galley(rect.center()-0.5*galley.size(), galley, color);
}

fn console_box(ui: &mut egui::Ui, id: impl std::hash::Hash, text: &str, height: f32) {
    if text.trim().is_empty(){return;}
    let p = colors(ui);
    egui::Frame::none().fill(p.input).rounding(Rounding::same(8.0))
        .stroke(Stroke::new(1.0_f32,p.line)).inner_margin(Margin::symmetric(10.0,8.0))
        .show(ui,|ui|{
            let size=egui::vec2(ui.available_width().max(1.0),height);
            ui.allocate_ui_with_layout(size,egui::Layout::top_down(egui::Align::Min),|ui|{
                // egui 0.28 otherwise clips only after an overflowing frame has already been painted.
                ui.set_clip_rect(ui.clip_rect().intersect(egui::Rect::from_min_size(ui.max_rect().min,size)));
                egui::ScrollArea::both().id_source(id).auto_shrink([false,false])
                    .max_height(height).stick_to_bottom(true).show(ui,|ui|{
                        ui.add(egui::Label::new(RichText::new(text).size(appearance::SMALL).color(p.text).monospace())
                            .wrap_mode(egui::TextWrapMode::Extend).selectable(true));
                    });
            });
        });
}

fn format_result_text(value: &serde_json::Value) -> String {
    if value
        .get("isError")
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
    {
        return format!(
            "错误：{}",
            value.get("error").and_then(|v| v.as_str()).unwrap_or("")
        );
    }
    format!(
        "exit={}\n{}{}",
        value.get("code").and_then(|v| v.as_i64()).unwrap_or(-1),
        value.get("stdout").and_then(|v| v.as_str()).unwrap_or(""),
        value
            .get("stderr")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(|s| format!("\n[stderr]\n{s}"))
            .unwrap_or_default()
    )
}

fn summarize_create(value: &serde_json::Value) -> String {
    if value
        .get("isError")
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
    {
        return String::new();
    }
    let env_id = value
        .pointer("/env/id")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    format!("已创建 {env_id} —— 到「总览」查看详情与启动。")
}

// ── 视觉与字体 ──────────────────────────────────────────────────────

/** 载入 CJK 字体（egui 默认字体不含中文）。候选顺序优先纯 ttf，兼容 ttc。 */
fn load_cjk_fonts(ctx: &egui::Context) {
    let candidates: &[&str] = &[
        "C:\\Windows\\Fonts\\msyh.ttc",
        "C:\\Windows\\Fonts\\Deng.ttf",
        "C:\\Windows\\Fonts\\simhei.ttf",
        "C:\\Windows\\Fonts\\simsun.ttc",
        "/System/Library/Fonts/PingFang.ttc",
        "/System/Library/Fonts/STHeiti Light.ttc",
        "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
        "/usr/share/fonts/truetype/wqy/wqy-microhei.ttc",
    ];
    for path in candidates {
        let Ok(bytes) = std::fs::read(path) else {
            continue;
        };
        let mut fonts = egui::FontDefinitions::default();
        fonts
            .font_data
            .insert("cjk".into(), egui::FontData::from_owned(bytes));
        fonts
            .families
            .get_mut(&egui::FontFamily::Proportional)
            .expect("proportional 存在")
            .insert(0, "cjk".into());
        fonts
            .families
            .get_mut(&egui::FontFamily::Monospace)
            .expect("monospace 存在")
            .push("cjk".into());
        ctx.set_fonts(fonts);
        return;
    }
    // 一个字体都没找到：界面仍可运行，但中文会显示为方框（README 有说明）
}

fn main() -> eframe::Result<()> {
    // Release uses panic=abort and has no console window. Preserve a local record
    // before aborting so rendering failures do not disappear without diagnostics.
    let previous_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        use std::io::Write;
        let home = api::data_home();
        if std::fs::create_dir_all(&home).is_ok() {
            if let Ok(mut log) = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(home.join("console-crash.log"))
            {
                let _ = writeln!(
                    log,
                    "{:?}\n{info}\n{}\n",
                    std::time::SystemTime::now(),
                    std::backtrace::Backtrace::force_capture()
                );
            }
        }
        previous_hook(info);
    }));
    let options = eframe::NativeOptions {
        viewport: window_chrome::native_viewport(),
        ..Default::default()
    };
    eframe::run_native(
        "AgentOS Console",
        options,
        Box::new(|cc| Ok(Box::new(App::new(cc)))),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn offline_app() -> App {
        let (tx, rx) = mpsc::channel();
        App {
            tx,
            rx,
            engine: None,
            connect_error: None,
            page: Page::Setup,
            results: HashMap::new(),
            busy: HashSet::new(),
            selected_env: None,
            cmd_buf: String::new(),
            exec_out: String::new(),
            snap_label: "clean".into(),
            snap_out: String::new(),
            attach_port: String::new(),
            wizard_backend: "qemu".into(),
            selected_entry: Some("qemu-ubuntu-24.04".into()),
            opt_mem: "2048".into(),
            opt_cpus: "2".into(),
            opt_cpu_preference: "auto".into(),
            opt_disk: "20".into(),
            opt_iso: String::new(),
            opt_image: String::new(),
            opt_install_dir: "D:\\AgentOS\\Computers".into(),
            use_local_image: false,
            opt_linux_desktop: true,
            preferences: Preferences::default(),
            opt_windows_automatic: true,
            opt_windows_index: "1".into(),
            opt_windows_locale: "zh-CN".into(),
            default_install_dir_input: "D:\\AgentOS\\Computers".into(),
            preferences_error: None,
            picker_error: None,
            picker_busy: false,
            create_note: None,
            settings_out: String::new(),
            mobile: mobile::MobileForm::default(),
            network: network::PanelState::default(),
            last_envs_refresh: std::time::Instant::now(),
            last_runtime_refresh: std::time::Instant::now(),
            runtime_received: None,
            last_jobs_refresh: std::time::Instant::now(),
            jobs_active: true,
            setup_selected: HashSet::new(),
            setup_confirm: false,
            permission_confirm: false,
            install_confirm: false,
            show_all_systems: false,
            pending_delete: None,
            delete_confirmation: String::new(),
        }
    }

    #[test]
    fn picker_does_not_clear_unresolved_preferences_save_errors() {
        let mut app=offline_app();
        app.preferences_error=Some("无法保存默认安装位置：拒绝访问".into());
        app.tx.send(Event::Picked{target:"install".into(),result:Ok(None)}).unwrap();
        app.handle_events();
        assert_eq!(app.preferences_error.as_deref(),Some("无法保存默认安装位置：拒绝访问"));
    }

    #[test]
    fn successful_or_cancelled_picker_clears_its_previous_error() {
        for value in [None, Some("D:\\虚拟电脑\\安装目录".to_string())] {
            let mut app=offline_app();
            let original=app.opt_install_dir.clone();
            app.picker_busy=true;
            app.picker_error=Some("无法打开文件选择器：program not found".into());
            app.tx.send(Event::Picked{target:"install".into(),result:Ok(value.clone())}).unwrap();
            app.handle_events();
            assert!(!app.picker_busy);
            assert!(app.picker_error.is_none(), "old picker error remains after successful retry/cancel");
            assert_eq!(app.opt_install_dir, value.unwrap_or(original));
        }
    }

    #[test]
    fn shell_titles_form_a_compact_top_group(){
        for dark in [false,true]{for width in [880.0,1180.0,1728.0]{for scale in [1.0,1.25,1.5,2.0]{
            let mut app=offline_app();app.preferences.dark=dark;
            let ctx=egui::Context::default();load_cjk_fonts(&ctx);appearance::apply(&ctx,dark);ctx.set_pixels_per_point(scale);
            let mut controls_left=0.0;
            let output=ctx.run(egui::RawInput{screen_rect:Some(egui::Rect::from_min_size(egui::Pos2::ZERO,egui::vec2(width,800.0))),..Default::default()},|ctx|{
                // Shared top header, then the compact navigation rail.
                controls_left=window_chrome::show(ctx).minimize.left();app.draw_sidebar(ctx);
                egui::CentralPanel::default().frame(Frame::none().inner_margin(Margin::symmetric(28.0,24.0))).show(ctx,|ui|content_column(ui,|ui|{ui.label("Page content");}));
            });
            let caption=text_bounds(&output,"AgentOS 工作台");
            let brand=text_bounds(&output,"CetaMesh");
            let gap=caption.left()-brand.right();
            assert!((12.0..=24.0).contains(&gap),"titles are not grouped at width {width}: brand={brand:?}, caption={caption:?}, gap={gap}");
            assert!(caption.right()<controls_left-16.0,"header text intrudes into window controls");
            assert!(brand.top()<38.0,"brand was not raised into the left caption space: {brand:?}");
            let ink=|needle:&str|output.shapes.iter().find_map(|s|if let egui::epaint::Shape::Text(t)=&s.shape{if t.galley.text()==needle{return Some(t.galley.mesh_bounds.translate(t.pos.to_vec2()));}None}else{None}).unwrap();
            let brand_ink=ink("CetaMesh");let caption_ink=ink("AgentOS 工作台");
            assert!((brand_ink.top()-caption_ink.top()).abs()*scale<=1.1,"visible title tops differ at scale {scale}: brand={brand_ink:?}, caption={caption_ink:?}");
        }}}
    }

    #[test]
    fn environment_switch_clears_capture_confirmation_without_rendering_network_panel(){
        let mut app=offline_app();
        app.select_environment(Some("qemu-a".into()));
        let cid="a".repeat(32);
        app.network.batch.selected.insert(cid.clone());
        app.network.batch.confirm=Some(vec![cid.clone()]);
        app.network.delete_confirm=Some(("qemu-a".into(),cid));
        app.select_environment(Some("docker-b".into()));
        app.select_environment(Some("qemu-a".into()));
        assert!(app.network.batch.selected.is_empty());
        assert!(app.network.batch.confirm.is_none());
        assert!(app.network.delete_confirm.is_none());
    }

    #[test]
    fn minimum_window_keeps_environments_reachable_below_permission_card(){
        let mut app=offline_app();app.jobs_active=false;
        app.results.insert("backends".into(),serde_json::json!({"wsl":{"available":true,"version":"1.0"},"qemu":{"available":true,"version":"1.0"},"docker":{"available":true,"version":"1.0"}}));
        app.results.insert("permission".into(),serde_json::json!({"canManage":false}));
        app.results.insert("envs".into(),serde_json::json!({"environments":[{"id":"reachable-env","backend":"docker","image":"ubuntu","liveStatus":"stopped"}]}));
        let ctx=egui::Context::default();load_cjk_fonts(&ctx);appearance::apply(&ctx,false);
        let mut output=egui::FullOutput::default();
        for frame in 0..12{
            let mut events=vec![egui::Event::PointerMoved(egui::pos2(600.0,500.0))];
            if frame>2{events.push(egui::Event::MouseWheel{unit:egui::MouseWheelUnit::Point,delta:egui::vec2(0.0,-120.0),modifiers:Default::default()});}
            output=ctx.run(egui::RawInput{screen_rect:Some(egui::Rect::from_min_size(egui::Pos2::ZERO,egui::vec2(880.0,600.0))),time:Some(frame as f64/10.0),events,..Default::default()},|ctx|{
                window_chrome::show(ctx);app.draw_sidebar(ctx);
                egui::CentralPanel::default().frame(Frame::none().inner_margin(Margin::symmetric(28.0,24.0))).show(ctx,|ui|app.draw_overview(ui));
            });
        }
        let visible=output.shapes.iter().filter_map(|s|if let egui::epaint::Shape::Text(t)=&s.shape{if t.galley.text()=="reachable-env"{return Some(egui::Rect::from_min_size(t.pos,t.galley.size()).intersect(s.clip_rect));}None}else{None}).any(|r|r.height()>=13.0&&r.bottom()<=600.0);
        assert!(visible,"environment cannot be scrolled into view below the permission card at 880x600");
    }

    #[test]
    fn command_action_keeps_its_padding_inside_a_narrow_environment_card(){
        let mut app=offline_app();app.selected_env=Some("layout-check-env".into());
        app.results.insert("permission".into(),serde_json::json!({"canManage":true}));
        app.results.insert("envs".into(),serde_json::json!({"environments":[{"id":"layout-check-env","backend":"docker","image":"ubuntu","liveStatus":"stopped"}]}));
        let ctx=egui::Context::default();load_cjk_fonts(&ctx);appearance::apply(&ctx,false);
        let mut content_right=0.0;
        let output=ctx.run(egui::RawInput{screen_rect:Some(egui::Rect::from_min_size(egui::Pos2::ZERO,egui::vec2(620.0,1200.0))),..Default::default()},|ctx|{
            egui::CentralPanel::default().show(ctx,|ui|{content_right=ui.available_rect_before_wrap().right();app.draw_overview(ui);});
        });
        let action=text_bounds(&output,"执行");
        assert!(action.right()+12.0<=content_right-16.0+1.5,"command action intrudes into card padding: {action:?}, right={content_right}");
    }

    #[test]
    fn clear_color_matches_the_shell_so_rounded_content_has_no_dark_seams() {
        let app=offline_app();
        for (visuals,rgb) in [(egui::Visuals::light(),[255.0,255.0,255.0]),(egui::Visuals::dark(),[24.0,27.0,30.0])]{
            let actual=eframe::App::clear_color(&app,&visuals);
            assert_eq!(actual,[rgb[0]/255.0,rgb[1]/255.0,rgb[2]/255.0,1.0]);
        }
    }

    #[test]
    fn active_setup_job_renders_only_finite_geometry() {
        for progress in [0.0, 1.0 / 3.0, 1.0] {
            let mut app = offline_app();
            app.results.insert(
                "jobs".into(),
                serde_json::json!({"setup": {
                    "title":"Backend setup", "status":"running", "progress":progress,
                    "steps":[{"title":"QEMU", "state":"running", "message":"Installing"}]
                }}),
            );
            let ctx = egui::Context::default();
            let output = ctx.run(
                egui::RawInput {
                    screen_rect: Some(egui::Rect::from_min_size(
                        egui::Pos2::ZERO,
                        egui::vec2(1180.0, 800.0),
                    )),
                    ..Default::default()
                },
                |ctx| {
                    egui::CentralPanel::default().show(ctx, |ui| {
                        app.draw_job(ui, "setup");
                    });
                },
            );
            for shape in &output.shapes {
                let bounds = shape.shape.visual_bounding_rect();
                assert!(
                    bounds == egui::Rect::NOTHING || bounds.is_finite(),
                    "non-finite job geometry at progress {progress}: {bounds:?}"
                );
            }
            let primitives = ctx.tessellate(output.shapes, output.pixels_per_point);
            for primitive in primitives {
                if let egui::epaint::Primitive::Mesh(mesh) = primitive.primitive {
                    assert!(
                        mesh.vertices.iter().all(|v| v.pos.is_finite()),
                        "non-finite mesh vertices"
                    );
                }
            }
        }
    }

    #[test]
    fn active_job_renders_inside_setup_and_install_pages() {
        for size in [egui::vec2(880.0, 600.0), egui::vec2(1180.0, 800.0)] {
            for page in [Page::Setup, Page::Create] {
                let mut app = offline_app();
                app.results.insert("jobs".into(), serde_json::json!({
                    "setup":{"title":"Prepare", "status":"running", "progress":0.33, "steps":[{"title":"Docker", "state":"running"}]},
                    "install":{"title":"Install", "status":"running", "progress":0.66, "steps":[{"title":"Connect", "state":"running"}]}
                }));
                app.results.insert(
                    "setup-plan".into(),
                    serde_json::json!({"steps":[{"id":"qemu","title":"QEMU","state":"ready"}]}),
                );
                app.results.insert(
                    "backends".into(),
                    serde_json::json!({"qemu":{"available":true}}),
                );
                app.results.insert("catalog".into(), serde_json::json!({"entries":[{"id":"qemu-ubuntu-24.04","backend":"qemu","label":"Ubuntu 24.04"}]}));
                let ctx = egui::Context::default();
                let output = ctx.run(
                    egui::RawInput {
                        screen_rect: Some(egui::Rect::from_min_size(egui::Pos2::ZERO, size)),
                        ..Default::default()
                    },
                    |ctx| {
                        egui::CentralPanel::default().show(ctx, |ui| match page {
                            Page::Setup => app.draw_setup(ui),
                            _ => app.draw_create(ui),
                        });
                    },
                );
                for shape in &output.shapes {
                    // Empty text intentionally has no mesh bounds in egui.
                    if matches!(&shape.shape, egui::epaint::Shape::Text(text) if text.galley.num_vertices == 0)
                    {
                        continue;
                    }
                    let bounds = shape.shape.visual_bounding_rect();
                    assert!(
                        bounds == egui::Rect::NOTHING || bounds.is_finite(),
                        "invalid active page geometry: {bounds:?}"
                    );
                }
                let _ = ctx.tessellate(output.shapes, output.pixels_per_point);
            }
        }
    }

    #[test]
    fn all_pages_render_in_both_themes_at_supported_sizes() {
        for dark in [false, true] {
            for size in [egui::vec2(620.0, 520.0), egui::vec2(1000.0, 740.0)] {
                for page in [Page::Overview, Page::Create, Page::Setup, Page::Settings] {
                    let mut app = offline_app();
                    app.preferences.dark = dark;
                    app.results.insert("settings".into(), serde_json::json!({"version":"2.0.0", "platform":"win32", "home":"D:/一个很长的配置文件目录/AgentOS/configuration", "registrations":{}}));
                    app.results.insert("backends".into(), serde_json::json!({"qemu":{"available":true},"docker":{"available":true},"wsl":{"available":true}}));
                    app.results.insert("setup-plan".into(), serde_json::json!({"steps":[{"id":"qemu","title":"QEMU", "state":"ready","message":"Ready"}]}));
                    app.results.insert("catalog".into(), serde_json::json!({"entries":[{"id":"qemu-ubuntu-24.04","backend":"qemu","label":"Ubuntu 24.04"}]}));
                    let ctx = egui::Context::default();
                    appearance::apply(&ctx, dark);
                    for _ in 0..2 {
                        let output = ctx.run(
                            egui::RawInput {
                                screen_rect: Some(egui::Rect::from_min_size(
                                    egui::Pos2::ZERO,
                                    size,
                                )),
                                ..Default::default()
                            },
                            |ctx| {
                                egui::CentralPanel::default().show(ctx, |ui| match page {
                                    Page::Overview => app.draw_overview(ui),
                                    Page::Create => app.draw_create(ui),
                                    Page::Setup => app.draw_setup(ui),
                                    Page::Settings => app.draw_settings(ui),
                                });
                            },
                        );
                        for primitive in ctx.tessellate(output.shapes, output.pixels_per_point) {
                            if let egui::epaint::Primitive::Mesh(mesh) = primitive.primitive {
                                assert!(mesh.vertices.iter().all(|v| v.pos.is_finite()));
                            }
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn format_result_text_renders_exec() {
        let value = serde_json::json!({ "code": 0, "stdout": "hello\n" });
        assert_eq!(format_result_text(&value), "exit=0\nhello\n");
    }

    #[test]
    fn format_result_text_renders_error() {
        let value = serde_json::json!({ "isError": true, "error": "boom" });
        assert_eq!(format_result_text(&value), "错误：boom");
    }

    fn text_bounds(output: &egui::FullOutput, needle: &str) -> egui::Rect {
        output.shapes.iter().find_map(|clipped| {
            if let egui::epaint::Shape::Text(text) = &clipped.shape {
                if text.galley.text() == needle {
                    return Some(egui::Rect::from_min_size(text.pos, text.galley.size()));
                }
            }
            None
        }).unwrap_or_else(|| panic!("missing rendered text: {needle}"))
    }

    #[test]
    fn network_panel_omits_expired_or_other_vm_isolation_reasons_and_keeps_request_errors() {
        let reason = "隔离已核验：仅允许本机管理转发";
        for (response_id, age_seconds, request_error, show_reason) in [
            ("vm-a", 0, false, true),
            ("vm-a", 11, false, false),
            ("vm-b", 0, false, false),
            ("vm-a", 11, true, false),
        ] {
            let mut app = offline_app();
            app.network.received.insert("vm-a".into(), std::time::Instant::now() - std::time::Duration::from_secs(age_seconds));
            let value = if request_error {
                serde_json::json!({"isError":true,"error":"网络核验请求失败"})
            } else {
                serde_json::json!({"id":response_id,"running":true,"mode":"isolated","configuredMode":"isolated","verified":true,"isolationVerified":true,"reason":reason})
            };
            app.results.insert("network:vm-a".into(), value);
            let ctx = egui::Context::default();
            load_cjk_fonts(&ctx);
            appearance::apply(&ctx, false);
            let output = ctx.run(egui::RawInput { screen_rect: Some(egui::Rect::from_min_size(egui::Pos2::ZERO,egui::vec2(850.0,700.0))), ..Default::default() }, |ctx| {
                egui::CentralPanel::default().show(ctx, |ui| app.draw_network(ui,"vm-a",&serde_json::json!({"liveStatus":"running","networkMode":"isolated"})));
            });
            let labels = output.shapes.iter().filter_map(|clipped| match &clipped.shape {
                egui::epaint::Shape::Text(text) => Some(text.galley.text()), _ => None,
            }).collect::<Vec<_>>();
            assert_eq!(labels.iter().any(|text| text.contains(reason)), show_reason,
                "incorrect successful isolation reason visibility for response_id={response_id}, age={age_seconds}, request_error={request_error}: {labels:?}");
            if !show_reason {
                assert!(labels.contains(&"实际网络：未知 / 未核验"));
                assert!(!labels.contains(&"实际网络：隔离 · 已核验"));
            }
            if request_error { assert!(labels.contains(&"网络核验请求失败")); }
        }
    }

    #[test]
    fn primary_action_text_is_centered_in_its_button() {
        for scale in [1.0, 1.25, 1.5, 2.0] {
            let ctx=egui::Context::default();load_cjk_fonts(&ctx);appearance::apply(&ctx,false);ctx.set_pixels_per_point(scale);
            let mut rect=egui::Rect::NOTHING;
            for _ in 0..3 {
                let output=ctx.run(egui::RawInput{screen_rect:Some(egui::Rect::from_min_size(egui::Pos2::ZERO,egui::vec2(800.0,500.0))),..Default::default()},|ctx|{
                    egui::CentralPanel::default().show(ctx,|ui|{rect=primary_button(ui,"选择并安装系统",true).rect;});
                });
                let text=text_bounds(&output,"选择并安装系统");
                assert!((text.center().x-rect.center().x).abs()<1.1,"primary text horizontal offset at scale {scale}: text={text:?}, button={rect:?}");
                assert!((text.center().y-rect.center().y).abs()<1.1,"primary text vertical offset at scale {scale}: text={text:?}, button={rect:?}");
            }
        }
    }

    #[test]
    fn long_console_output_is_clipped_before_following_controls() {
        let log=(0..150).map(|i|format!("UEFI_BOOT_LOG_{i}: a long Windows Boot Manager log message with escaped path \\\\EFI\\\\Microsoft\\\\Boot\\\\bootmgfw.efi")).collect::<Vec<_>>().join("\n");
        for dark in [false,true] {
            let ctx=egui::Context::default();load_cjk_fonts(&ctx);appearance::apply(&ctx,dark);
            let mut after=egui::Rect::NOTHING;
            for _ in 0..3 {
                let output=ctx.run(egui::RawInput{screen_rect:Some(egui::Rect::from_min_size(egui::Pos2::ZERO,egui::vec2(850.0,600.0))),..Default::default()},|ctx|{
                    egui::CentralPanel::default().show(ctx,|ui|{
                        egui::ScrollArea::vertical().id_source("outer-log-repro").show(ui,|ui|{
                            console_box(ui,"repro-output",&log,90.0);after=ui.button("切换为隔离网络").rect;
                        });
                    });
                });
                for clipped in &output.shapes {
                    if let egui::epaint::Shape::Text(text)=&clipped.shape {
                        if text.galley.text().starts_with("UEFI_BOOT_LOG_") {
                            let visible=clipped.shape.visual_bounding_rect().intersect(clipped.clip_rect);
                            assert!(visible.max.y<=after.min.y,"log overpaints next control: visible={visible:?}, after={after:?}, clip={:?}",clipped.clip_rect);
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn job_step_status_and_title_share_vertical_center() {
        let mut app=offline_app();app.results.insert("jobs".into(),serde_json::json!({"install":{"title":"安装系统","status":"running","progress":0.0,"steps":[{"title":"创建系统磁盘","state":"running","message":"从官方源下载并校验系统镜像；首次安装可能需要数分钟"}]}}));
        let ctx=egui::Context::default();load_cjk_fonts(&ctx);appearance::apply(&ctx,false);
        let output=ctx.run(egui::RawInput{screen_rect:Some(egui::Rect::from_min_size(egui::Pos2::ZERO,egui::vec2(1000.0,600.0))),..Default::default()},|ctx|{
            egui::CentralPanel::default().show(ctx,|ui|app.draw_job(ui,"install"));
        });
        let badge=text_bounds(&output,"执行中");let title=text_bounds(&output,"创建系统磁盘");
        assert!((badge.center().y-title.center().y).abs()<2.0,"step status/title mismatch: badge={badge:?}, title={title:?}");
    }

    #[test]
    fn windows_readiness_title_aligns_with_status_badge() {
        let mut app=offline_app();app.results.insert("windows11-host".into(),serde_json::json!({"available":true,"qxl":true}));
        let ctx=egui::Context::default();load_cjk_fonts(&ctx);appearance::apply(&ctx,false);
        let output=ctx.run(egui::RawInput{screen_rect:Some(egui::Rect::from_min_size(egui::Pos2::ZERO,egui::vec2(1100.0,500.0))),..Default::default()},|ctx|{
            egui::CentralPanel::default().show(ctx,|ui|{app.draw_standard_host(ui);});
        });
        let title=text_bounds(&output,"Windows 标准与高清显示环境");let state=text_bounds(&output,"TPM 2.0 / Secure Boot / QXL 已就绪");
        assert!((title.center().y-state.center().y).abs()<2.0,"readiness header mismatch: title={title:?}, state={state:?}");
    }

    #[test]
    fn android_sdk_link_aligns_with_save_button() {
        let mut app=offline_app();app.wizard_backend="android".into();
        let ctx=egui::Context::default();load_cjk_fonts(&ctx);appearance::apply(&ctx,false);
        let output=ctx.run(egui::RawInput{screen_rect:Some(egui::Rect::from_min_size(egui::Pos2::ZERO,egui::vec2(1100.0,900.0))),..Default::default()},|ctx|{
            egui::CentralPanel::default().show(ctx,|ui|app.draw_mobile_create(ui));
        });
        let button=text_bounds(&output,"保存 SDK 位置并检测");let link=text_bounds(&output,"获取官方 SDK");
        assert!((button.center().y-link.center().y).abs()<2.0,"SDK link/button mismatch: button={button:?}, link={link:?}");
    }

    #[test]
    fn job_titles_keep_one_column_for_all_step_states() {
        let mut app=offline_app();app.results.insert("jobs".into(),serde_json::json!({"install":{"title":"安装系统","status":"running","progress":0.2,"steps":[{"title":"创建系统磁盘","state":"running"},{"title":"启动电脑","state":"queued"},{"title":"验证系统就绪","state":"ready"}]}}));
        let ctx=egui::Context::default();load_cjk_fonts(&ctx);appearance::apply(&ctx,false);
        let output=ctx.run(egui::RawInput{screen_rect:Some(egui::Rect::from_min_size(egui::Pos2::ZERO,egui::vec2(1000.0,600.0))),..Default::default()},|ctx|{
            egui::CentralPanel::default().show(ctx,|ui|app.draw_job(ui,"install"));
        });
        let first=text_bounds(&output,"创建系统磁盘");
        for title in ["启动电脑","验证系统就绪"] {
            let next=text_bounds(&output,title);assert!((next.min.x-first.min.x).abs()<1.1,"step title columns differ: {first:?} / {next:?}");
        }
    }

    #[test]
    fn sidebar_has_only_one_navigation_area_without_duplicate_theme_footer() {
        let mut app=offline_app();let ctx=egui::Context::default();load_cjk_fonts(&ctx);appearance::apply(&ctx,false);
        let output=ctx.run(egui::RawInput{screen_rect:Some(egui::Rect::from_min_size(egui::Pos2::ZERO,egui::vec2(1180.0,800.0))),..Default::default()},|ctx|app.draw_sidebar(ctx));
        let texts:Vec<_>=output.shapes.iter().filter_map(|s|if let egui::epaint::Shape::Text(t)=&s.shape{Some(t.galley.text())}else{None}).collect();
        assert!(!texts.contains(&"白色")&&!texts.contains(&"黑色"),"theme choice duplicated in sidebar: {texts:?}");
        assert!(!texts.iter().any(|text|text.contains("POWERED BY")||text.contains("INTELLIGENT COLLABORATION")),"decorative footer competes with navigation");
    }

    #[test]
    fn sidebar_navigation_text_is_centered_without_space_padding() {
        let mut app=offline_app();let ctx=egui::Context::default();load_cjk_fonts(&ctx);appearance::apply(&ctx,false);
        let mut sidebar_right=0.0;
        let output=ctx.run(egui::RawInput{screen_rect:Some(egui::Rect::from_min_size(egui::Pos2::ZERO,egui::vec2(1180.0,800.0))),..Default::default()},|ctx|{app.draw_sidebar(ctx);sidebar_right=ctx.available_rect().left();});
        for label in ["我的电脑","安装系统","环境准备","设置"] {
            let text=output.shapes.iter().find_map(|s|if let egui::epaint::Shape::Text(t)=&s.shape{if t.galley.text().trim()==label{Some(t)}else{None}}else{None}).expect("navigation missing");
            assert_eq!(text.galley.text(),label,"navigation uses whitespace as padding");
            let bounds=egui::Rect::from_min_size(text.pos,text.galley.size());
            assert!((bounds.center().x-sidebar_right/2.0).abs()<1.1,"navigation not centered in sidebar: {bounds:?}");
        }
    }

    #[test]
    fn wide_page_content_has_equal_left_and_right_gutters() {
        let ctx=egui::Context::default();let mut column=egui::Rect::NOTHING;let mut parent=egui::Rect::NOTHING;
        let _=ctx.run(egui::RawInput{screen_rect:Some(egui::Rect::from_min_size(egui::Pos2::ZERO,egui::vec2(1800.0,900.0))),..Default::default()},|ctx|{
            egui::CentralPanel::default().show(ctx,|ui|{parent=ui.available_rect_before_wrap();content_column(ui,|ui|{column=ui.max_rect();ui.label("Page");});});
        });
        assert!((column.center().x-parent.center().x).abs()<1.1,"wide content anchored to one side: parent={parent:?}, column={column:?}");
        assert!(column.width()<=1120.1);
    }

    #[test]
    fn page_scroll_handle_stays_outside_cards_and_never_becomes_a_thick_pill() {
        for dark in [false,true] {
            let ctx=egui::Context::default();appearance::apply(&ctx,dark);let mut content=egui::Rect::NOTHING;let mut output=egui::FullOutput::default();
            for frame in 0..25 {
                output=ctx.run(egui::RawInput{screen_rect:Some(egui::Rect::from_min_size(egui::Pos2::ZERO,egui::vec2(900.0,500.0))),time:Some(frame as f64/30.0),events:vec![egui::Event::PointerMoved(egui::pos2(890.0,40.0))],..Default::default()},|ctx|{
                    egui::CentralPanel::default().show(ctx,|ui|{
                        egui::ScrollArea::vertical().id_source("scroll-gutter-repro").max_height(180.0).show(ui,|ui|{
                            card(ui,colors(ui).panel,|ui|ui.set_min_height(700.0));content=ui.min_rect();
                        });
                    });
                });
            }
            let handles:Vec<_>=output.shapes.iter().filter_map(|s|if let egui::epaint::Shape::Rect(r)=&s.shape{let rect=r.rect;if rect.width()>0.5&&rect.width()<12.1&&rect.height()>15.0&&rect.height()<170.0{Some(rect)}else{None}}else{None}).collect();
            assert!(!handles.is_empty(),"scroll handle not rendered");
            for rect in handles {
                assert!(rect.width()<=6.1,"overwide scrollbar: {rect:?}");
                assert!(rect.left()>=content.right()+2.0,"scrollbar overlays card: handle={rect:?}, content={content:?}");
            }
        }
    }

    #[test]
    fn empty_output_does_not_create_blank_console_panels() {
        let ctx=egui::Context::default();let mut before=0.0;let mut after=0.0;
        let _=ctx.run(egui::RawInput::default(),|ctx|{
            egui::CentralPanel::default().show(ctx,|ui|{
                before=ui.cursor().min.y;console_box(ui,"empty-output","",110.0);after=ui.cursor().min.y;
            });
        });
        assert!((after-before).abs()<1.0,"empty output consumes {} points",after-before);
    }
}
