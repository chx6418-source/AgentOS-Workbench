use super::*;
use base64::Engine as _;

pub(super) struct MobileForm {
    pub android_sdk: String,
    pub android_image: String,
    pub android_license: bool,
    pub ios_host: String,
    pub ios_user: String,
    pub ios_port: String,
    pub ios_key: String,
    pub ios_known_hosts: String,
    pub ios_runtime: String,
    pub ios_device: String,
    pub app_path: String,
    pub preview_env: Option<String>,
    preview_image: Option<egui::ColorImage>,
    preview_texture: Option<egui::TextureHandle>,
}

impl Default for MobileForm {
    fn default() -> Self {
        Self {
            android_sdk: String::new(),
            android_image: "system-images;android-35;google_apis;x86_64".into(),
            android_license: false,
            ios_host: String::new(),
            ios_user: String::new(),
            ios_port: "22".into(),
            ios_key: String::new(),
            ios_known_hosts: String::new(),
            ios_runtime: String::new(),
            ios_device: String::new(),
            app_path: String::new(),
            preview_env: None,
            preview_image: None,
            preview_texture: None,
        }
    }
}

impl MobileForm {
    pub(super) fn receive_inventory(&mut self, value: &serde_json::Value) {
        if self.android_sdk.is_empty() {
            self.android_sdk = value["android"]["sdkRoot"].as_str().unwrap_or("").into();
        }
        if let Some(images) = value["android"]["systemImages"].as_array() {
            if !images
                .iter()
                .any(|v| v.as_str() == Some(&self.android_image))
            {
                if let Some(image) = images.first().and_then(|v| v.as_str()) {
                    self.android_image = image.into();
                }
            }
        }
        let ios = &value["ios"];
        if self.ios_host.is_empty() {
            self.ios_host = ios["connection"]["host"].as_str().unwrap_or("").into();
            self.ios_user = ios["connection"]["user"].as_str().unwrap_or("").into();
        }
        if self.ios_runtime.is_empty() {
            self.ios_runtime = ios["runtimes"]
                .as_array()
                .and_then(|v| v.first())
                .and_then(|v| v["identifier"].as_str())
                .unwrap_or("")
                .into();
        }
        if self.ios_device.is_empty() {
            self.ios_device = ios["deviceTypes"]
                .as_array()
                .and_then(|v| {
                    v.iter()
                        .find(|d| d["name"].as_str().unwrap_or("").contains("iPhone"))
                })
                .and_then(|v| v["identifier"].as_str())
                .unwrap_or("")
                .into();
        }
    }
    pub(super) fn receive_screenshot(&mut self, value: &serde_json::Value) -> Result<(), String> {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(value["data"].as_str().ok_or("没有收到截图")?)
            .map_err(|_| "截图数据格式无效")?;
        if bytes.len() > 300 * 1024 {
            return Err("截图超过大小限制".into());
        }
        let mut reader = image::ImageReader::new(std::io::Cursor::new(bytes))
            .with_guessed_format()
            .map_err(|_| "截图格式无效")?;
        let mut limits = image::Limits::default();
        limits.max_image_width = Some(4096);
        limits.max_image_height = Some(4096);
        limits.max_alloc = Some(64 * 1024 * 1024);
        reader.limits(limits);
        let image = reader.decode().map_err(|_| "无法解码设备截图")?.to_rgba8();
        self.preview_image = Some(egui::ColorImage::from_rgba_unmultiplied(
            [image.width() as usize, image.height() as usize],
            image.as_raw(),
        ));
        self.preview_texture = None;
        Ok(())
    }
}

impl App {
    pub(super) fn draw_standard_host(&mut self, ui: &mut egui::Ui) -> bool {
        let p = colors(ui);
        let host = self
            .results
            .get("windows11-host")
            .cloned()
            .unwrap_or_default();
        let ready = host["available"].as_bool().unwrap_or(false) && host["qxl"].as_bool().unwrap_or(false);
        card(ui, if ready { p.selected } else { p.panel }, |ui| {
            control_row(ui,|ui| {
                ui.label(RichText::new("Windows 标准与高清显示环境").strong());
                badge(
                    ui,
                    if ready {
                        "TPM 2.0 / Secure Boot / QXL 已就绪"
                    } else {
                        "需要准备"
                    },
                    if ready { p.ok } else { p.warn },
                );
            });
            ui.label(RichText::new(if ready { "QXL 高清显示、独立光标、USB 绝对定位鼠标与 TigerVNC；新系统自动准备签名显示驱动。" } else { "准备专属 WSL 主机、UEFI Secure Boot、TPM 2.0 与 QXL 显示模块。下载 Ubuntu 官方组件，约需数 GB 磁盘空间。" }).size(appearance::DESCRIPTION).color(p.muted));
            if !ready {
                if let Some(reason) = host["reason"].as_str() {
                    ui.colored_label(p.warn, reason);
                }
                if ui
                    .add_enabled(
                        self.can_manage() && !self.jobs_active,
                        egui::Button::new("准备标准运行环境"),
                    )
                    .clicked()
                {
                    let body =
                        serde_json::json!({"installDir":self.opt_install_dir,"confirm":true});
                    self.spawn_call("host-start", move |e| {
                        api::post(e, "windows11-prepare", &body)
                    });
                }
                if !self.can_manage() {
                    self.draw_permission(ui);
                }
            }
            control_row(ui,|ui| {
                if ui.button("重新检测").clicked() {
                    self.get("windows11-host", "windows11-host");
                }
            });
            ui.label(RichText::new("保留原 ISO 和磁盘，不跳过 Windows 硬件检查。").size(appearance::SMALL).color(p.faint));
        });
        self.draw_job(ui, "host");
        for key in ["host-start"] {
            if let Some(error) = self.results.get(key).and_then(|v| v["error"].as_str()) {
                ui.colored_label(p.error, error);
            }
        }
        ready
    }

    pub(super) fn draw_mobile_create(&mut self, ui: &mut egui::Ui) {
        let p = colors(ui);
        let is_ios = self.wizard_backend == "ios";
        let mobile = self.results.get("mobile").cloned().unwrap_or_default();
        let info = &mobile[if is_ios { "ios" } else { "android" }];
        let ready = info["available"].as_bool().unwrap_or(false);
        if !is_ios {
            card(ui, p.panel, |ui| {
                ui.label(RichText::new("Android 官方模拟器").size(appearance::SECTION).strong());
                ui.label(RichText::new("使用官方 SDK 的独立 AVD，支持启动、停止、ADB shell、安装 APK 和截图。Shell 默认不是 root。 ").size(appearance::DESCRIPTION).color(p.muted));
                badge(
                    ui,
                    if ready {
                        "SDK 已就绪"
                    } else {
                        "需要 Android SDK"
                    },
                    if ready { p.ok } else { p.warn },
                );
                if let Some(reason) = info["reason"].as_str() {
                    ui.label(RichText::new(reason).size(appearance::DESCRIPTION).color(p.muted));
                }
                ui.add_space(8.0);
                ui.label("SDK 文件夹");
                let (_, browse) = path_row(
                    ui,
                    &mut self.mobile.android_sdk,
                    "例如 D:\\Android\\Sdk",
                    !self.picker_busy,
                );
                if browse {
                    self.pick_path("android-sdk");
                }
                control_row(ui,|ui| {
                    if ui
                        .add_enabled(self.can_manage(), egui::Button::new("保存 SDK 位置并检测"))
                        .clicked()
                    {
                        let body =
                            serde_json::json!({"sdkRoot":self.mobile.android_sdk,"confirm":true});
                        self.spawn_call("mobile-config", move |e| {
                            api::post(e, "android-sdk", &body)
                        });
                    }
                    ui.hyperlink_to("获取官方 SDK", "https://developer.android.com/studio");
                });
                ui.add_space(6.0);
                ui.label("系统镜像 SDK 包 ID");
                if ui
                    .add(appearance::text_edit(&mut self.mobile.android_image).desired_width(f32::INFINITY))
                    .changed()
                {
                    self.install_confirm = false;
                }
                if let Some(images) = info["systemImages"].as_array() {
                    egui::ComboBox::from_id_source("android-image")
                        .selected_text(&self.mobile.android_image)
                        .width(390.0_f32.min(ui.available_width()))
                        .show_ui(ui, |ui| {
                            for image in images.iter().filter_map(|v| v.as_str()) {
                                if ui
                                    .selectable_value(
                                        &mut self.mobile.android_image,
                                        image.into(),
                                        image,
                                    )
                                    .changed()
                                {
                                    self.install_confirm = false;
                                }
                            }
                        });
                }
                ui.checkbox(
                    &mut self.mobile.android_license,
                    "我已阅读并接受所选 Android SDK 包的官方许可",
                );
                if ui
                    .add_enabled(
                        self.can_manage() && self.mobile.android_license && !self.jobs_active,
                        egui::Button::new("安装所选 SDK 组件 / 系统镜像"),
                    )
                    .clicked()
                {
                    let body = serde_json::json!({"systemImage":self.mobile.android_image,"acceptLicenses":true});
                    self.spawn_call("android-start", move |e| {
                        api::post(e, "android-prepare", &body)
                    });
                }
                ui.label(
                    RichText::new(
                        "需先有 Command-Line Tools 与兼容 JDK；SDK 工具存在不等于系统已开机。 ",
                    )
                    .size(appearance::SMALL)
                    .color(p.faint),
                );
            });
            ui.add_space(8.0);
            card(ui, p.panel, |ui| {
                ui.label(RichText::new("设备数据位置").strong());
                let (changed, browse) = path_row(
                    ui,
                    &mut self.opt_install_dir,
                    "选择独立 AVD 安装位置",
                    !self.picker_busy,
                );
                if changed {
                    self.install_confirm = false;
                }
                if browse {
                    self.pick_path("install");
                }
                control_row(ui,|ui| {
                    ui.label("内存 MB");
                    if ui
                        .add(appearance::text_edit(&mut self.opt_mem).desired_width(90.0))
                        .changed()
                    {
                        self.install_confirm = false;
                    }
                });
            });
            self.draw_job(ui, "android");
        } else {
            card(ui, p.panel, |ui| {
                ui.label(RichText::new("iOS · 连接远程 Mac").size(appearance::SECTION).strong());
                ui.label(RichText::new("通过 SSH 管理 Mac 上的官方 Xcode Simulator。Windows 本机不运行 iOS；需要 Mac、Xcode 与已安装的 iOS 运行时。 ").size(appearance::DESCRIPTION).color(p.muted));
                ui.label(RichText::new("支持创建、启动、停止、删除自有模拟器、安装 Simulator .app 与截图。实时交互通过 Mac 远程桌面完成。 ").size(appearance::DESCRIPTION).color(p.muted));
                badge(
                    ui,
                    if ready {
                        "Mac 与运行时已就绪"
                    } else {
                        "等待 Mac 连接"
                    },
                    if ready { p.ok } else { p.warn },
                );
                if let Some(reason) = info["reason"].as_str() {
                    ui.label(RichText::new(reason).size(appearance::DESCRIPTION).color(p.muted));
                }
                ui.add_space(8.0);
                egui::Grid::new("ios-ssh-fields")
                    .num_columns(2)
                    .spacing([14.0, 10.0])
                    .show(ui, |ui| {
                        ui.label("Mac 地址");
                        ui.add(
                            appearance::text_edit(&mut self.mobile.ios_host)
                                .hint_text("mac.local 或 IP")
                                .desired_width(320.0),
                        );
                        ui.end_row();
                        ui.label("SSH 用户");
                        ui.add(
                            appearance::text_edit(&mut self.mobile.ios_user)
                                .desired_width(320.0),
                        );
                        ui.end_row();
                        ui.label("SSH 端口");
                        ui.add(
                            appearance::text_edit(&mut self.mobile.ios_port)
                                .desired_width(80.0),
                        );
                        ui.end_row();
                    });
                ui.label("私钥文件（仅选择路径，不输入密钥内容）");
                let (_, browse) = path_row(
                    ui,
                    &mut self.mobile.ios_key,
                    "选择本机 SSH 私钥；已配置时留空可保留",
                    !self.picker_busy,
                );
                if browse {
                    self.pick_path("ios-key");
                }
                ui.label("已核验主机的 known_hosts 文件");
                let (_, browse) = path_row(
                    ui,
                    &mut self.mobile.ios_known_hosts,
                    "选择已信任 Mac 的 known_hosts",
                    !self.picker_busy,
                );
                if browse {
                    self.pick_path("ios-known");
                }
                if ui
                    .add_enabled(
                        self.can_manage() && !self.jobs_active,
                        egui::Button::new("保存连接并检测 Mac"),
                    )
                    .clicked()
                {
                    if let Ok(port) = self.mobile.ios_port.parse::<u16>() {
                        let body = serde_json::json!({"host":self.mobile.ios_host,"user":self.mobile.ios_user,"port":port,"privateKeyPath":self.mobile.ios_key,"knownHostsPath":self.mobile.ios_known_hosts,"confirm":true});
                        self.spawn_call("mobile-config", move |e| {
                            api::post(e, "ios-connection", &body)
                        });
                    } else {
                        self.preferences_error = Some("SSH 端口请输入 1–65535 的整数".into());
                    }
                }
                ui.label(RichText::new("严格核验 SSH 主机密钥，不自动信任未知 Mac。更换连接前请先处理旧连接中的模拟器。 ").size(appearance::SMALL).color(p.faint));
                ui.hyperlink_to("Apple Simulator 使用说明", "https://developer.apple.com/documentation/xcode/running-your-app-on-simulated-or-physical-devices");
            });
            if ready {
                card(ui, p.panel, |ui| {
                    ui.label("选择 Mac 上的 iOS 运行时与设备");
                    egui::ComboBox::from_id_source("ios-runtime")
                        .selected_text(&self.mobile.ios_runtime)
                        .width(400.0_f32.min(ui.available_width()))
                        .show_ui(ui, |ui| {
                            for item in info["runtimes"].as_array().into_iter().flatten() {
                                if let Some(id) = item["identifier"].as_str() {
                                    if ui
                                        .selectable_value(
                                            &mut self.mobile.ios_runtime,
                                            id.into(),
                                            item["name"].as_str().unwrap_or(id),
                                        )
                                        .changed()
                                    {
                                        self.install_confirm = false;
                                    }
                                }
                            }
                        });
                    egui::ComboBox::from_id_source("ios-device")
                        .selected_text(&self.mobile.ios_device)
                        .width(400.0_f32.min(ui.available_width()))
                        .show_ui(ui, |ui| {
                            for item in info["deviceTypes"].as_array().into_iter().flatten() {
                                if let Some(id) = item["identifier"].as_str() {
                                    if ui
                                        .selectable_value(
                                            &mut self.mobile.ios_device,
                                            id.into(),
                                            item["name"].as_str().unwrap_or(id),
                                        )
                                        .changed()
                                    {
                                        self.install_confirm = false;
                                    }
                                }
                            }
                        });
                });
            }
        }
        ui.add_space(10.0);
        self.draw_permission(ui);
        ui.add_space(8.0);
        ui.checkbox(
            &mut self.install_confirm,
            if is_ios {
                "确认在所选 Mac 上创建独立 iOS Simulator"
            } else {
                "确认创建独立 Android 虚拟设备"
            },
        );
        if primary_button(
            ui,
            "创建并启动设备",
            ready
                && self.can_manage()
                && self.install_confirm
                && !self.jobs_active
                && !self.busy.contains("install-start")
                && (!is_ios
                    || (!self.mobile.ios_runtime.is_empty() && !self.mobile.ios_device.is_empty())),
        )
        .clicked()
        {
            self.create_env();
        }
        control_row(ui,|ui| {
            if ui.button("重新检测移动设备环境").clicked() {
                self.get("mobile", "mobile");
                self.get("backends", "backend_list");
            }
            if self.busy.contains("mobile") {
                ui.add(egui::Spinner::new().size(16.0));
            }
        });
        for key in ["mobile", "mobile-config", "android-start", "install-start"] {
            if let Some(error) = self.results.get(key).and_then(|v| v["error"].as_str()) {
                ui.colored_label(p.error, error);
            }
        }
        self.draw_job(ui, "install");
    }

    pub(super) fn draw_mobile_device(&mut self, ui: &mut egui::Ui, id: &str, backend: &str) {
        let p = colors(ui);
        let ios = backend == "ios";
        ui.label(
            RichText::new(if ios {
                "iOS Simulator · Mac 上运行"
            } else {
                "Android Emulator · ADB 连接"
            })
            .strong()
            .color(p.text),
        );
        ui.label(
            RichText::new(if ios {
                "提供受限的设备操作，不提供 Mac 宿主 shell 或通用文件访问。 "
            } else {
                "ADB shell 默认使用 shell 用户；不是 root。 "
            })
            .size(appearance::DESCRIPTION)
            .color(p.muted),
        );
        if ui
            .add_enabled(
                self.can_manage() && !self.busy.contains("device-screenshot"),
                egui::Button::new("获取设备截图"),
            )
            .clicked()
        {
            self.mobile.preview_env = Some(id.into());
            self.call_tool(
                "device-screenshot",
                "agentos_device_screenshot",
                serde_json::json!({"id":id}),
            );
        }
        ui.label(if ios {
            "Mac 上的 Simulator .app 完整路径"
        } else {
            "本机 APK 完整路径"
        });
        if ios {
            ui.add(appearance::text_edit(&mut self.mobile.app_path).desired_width(f32::INFINITY));
        } else {
            let (_, browse) = path_row(
                ui,
                &mut self.mobile.app_path,
                "选择 .apk 文件",
                !self.picker_busy,
            );
            if browse {
                self.pick_path("mobile-app");
            }
        }
        if ui
            .add_enabled(
                self.can_manage()
                    && !self.mobile.app_path.is_empty()
                    && !self.busy.contains("device-app"),
                egui::Button::new("安装应用到此设备"),
            )
            .clicked()
        {
            self.call_tool(
                "device-app",
                "agentos_app_install",
                serde_json::json!({"id":id,"appPath":self.mobile.app_path}),
            );
        }
        for key in ["device-screenshot", "device-app"] {
            if let Some(value) = self.results.get(key) {
                if let Some(error) = value["error"].as_str() {
                    ui.colored_label(p.error, error);
                } else if key == "device-app" && value["installed"] == true {
                    ui.colored_label(p.ok, "应用已安装");
                }
            }
        }
        if self.mobile.preview_env.as_deref() == Some(id) {
            if self.mobile.preview_texture.is_none() {
                if let Some(image) = &self.mobile.preview_image {
                    self.mobile.preview_texture = Some(ui.ctx().load_texture(
                        "device-preview",
                        image.clone(),
                        egui::TextureOptions::LINEAR,
                    ));
                }
            }
            if let Some(texture) = &self.mobile.preview_texture {
                let scale = (360.0_f32.min(ui.available_width()) / texture.size_vec2().x).min(1.0);
                ui.image((texture.id(), texture.size_vec2() * scale));
            }
        }
    }
}
