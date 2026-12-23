use egui::{Color32, Rounding, Stroke};
use std::path::Path;

pub const CONTROL_HEIGHT:f32=34.0;
pub const BODY:f32=13.0;
pub const SMALL:f32=11.5;
pub const DESCRIPTION:f32=12.0;
pub const SECTION:f32=15.0;
pub const PAGE_GAP:f32=12.0;
pub const SIDEBAR_WIDTH:f32=176.0;
pub const PAGE_INSET:f32=28.0;
pub const CONTENT_MAX:f32=1120.0;
pub const SHELL_TOP:f32=12.0;
pub const BRAND_SIZE:f32=20.0;
pub const CAPTION_SIZE:f32=18.0;
pub const CAPTION_HEIGHT:f32=48.0;
pub const BRAND_NAME:&str="CetaMesh";

pub fn page_header(ui:&mut egui::Ui,section:&str,title:&str,description:&str){
    let p=colors(ui);
    ui.scope(|ui|{
        ui.spacing_mut().item_spacing.y=4.0;
        ui.label(egui::RichText::new(format!("工作台 / {section}")).size(SMALL).color(p.faint));
        ui.label(egui::RichText::new(title).size(22.0).strong().color(p.text));
        ui.label(egui::RichText::new(description).size(DESCRIPTION).color(p.muted));
    });
    ui.add_space(PAGE_GAP);
}

pub fn text_edit(value:&mut String)->egui::TextEdit<'_>{
    egui::TextEdit::singleline(value).font(egui::TextStyle::Body)
        .margin(egui::Margin::symmetric(10.0,7.0)).min_size(egui::vec2(0.0,CONTROL_HEIGHT))
}

#[derive(Clone, Default)]
pub struct Preferences {
    pub dark: bool,
    pub default_install_dir: String,
}

impl Preferences {
    pub fn load_from(file: &Path) -> Self {
        let value = std::fs::read_to_string(file)
            .ok()
            .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
            .unwrap_or_default();
        Self {
            dark: value["dark"].as_bool().unwrap_or(false),
            default_install_dir: value["defaultInstallDir"].as_str().unwrap_or("").into(),
        }
    }
    pub fn save_to(&self, file: &Path) -> Result<(), String> {
        if let Some(parent) = file.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let staging = file.with_extension(format!("tmp-{}", std::process::id()));
        let value =
            serde_json::json!({"dark":self.dark,"defaultInstallDir":self.default_install_dir});
        std::fs::write(
            &staging,
            serde_json::to_vec_pretty(&value).map_err(|e| e.to_string())?,
        )
        .map_err(|e| e.to_string())?;
        std::fs::rename(&staging, file).map_err(|e| format!("无法保存界面偏好：{e}"))
    }
}

#[derive(Clone, Copy)]
pub struct Palette {
    pub bg: Color32,
    pub sidebar: Color32,
    pub panel: Color32,
    pub selected: Color32,
    pub line: Color32,
    pub text: Color32,
    pub muted: Color32,
    pub faint: Color32,
    pub accent: Color32,
    pub accent_text: Color32,
    pub ok: Color32,
    pub warn: Color32,
    pub error: Color32,
    pub input: Color32,
}

pub fn palette(dark: bool) -> Palette {
    let rgb = |v: u32| Color32::from_rgb((v >> 16) as u8, (v >> 8) as u8, v as u8);
    if dark {
        Palette {
            bg: rgb(0x121416),
            sidebar: rgb(0x181B1E),
            panel: rgb(0x1D2125),
            selected: rgb(0x263A31),
            line: rgb(0x343B40),
            text: rgb(0xF1F4F6),
            muted: rgb(0xBAC3C9),
            faint: rgb(0x97A3AC),
            accent: rgb(0x42785D),
            accent_text: rgb(0xA6DABC),
            ok: rgb(0x92D3AD),
            warn: rgb(0xE7BC7E),
            error: rgb(0xF3A4A0),
            input: rgb(0x15191C),
        }
    } else {
        Palette {
            bg: rgb(0xF4F6F8),
            sidebar: rgb(0xFFFFFF),
            panel: rgb(0xFFFFFF),
            selected: rgb(0xEAF3EE),
            line: rgb(0xDEE4E8),
            text: rgb(0x20282E),
            muted: rgb(0x52616C),
            faint: rgb(0x657681),
            accent: rgb(0x3F7259),
            accent_text: rgb(0x315F49),
            ok: rgb(0x28714D),
            warn: rgb(0x946021),
            error: rgb(0xB44646),
            input: rgb(0xF6F8FA),
        }
    }
}

pub fn colors(ui: &egui::Ui) -> Palette {
    palette(ui.visuals().dark_mode)
}

pub fn apply(ctx: &egui::Context, dark: bool) {
    let p = palette(dark);
    ctx.send_viewport_cmd(egui::ViewportCommand::SetTheme(if dark {
        egui::SystemTheme::Dark
    } else {
        egui::SystemTheme::Light
    }));
    ctx.set_visuals(if dark {
        egui::Visuals::dark()
    } else {
        egui::Visuals::light()
    });
    ctx.style_mut(|style| {
        let v = &mut style.visuals;
        v.override_text_color = Some(p.text);
        v.panel_fill = p.bg;
        v.window_fill = p.panel;
        v.extreme_bg_color = p.input;
        v.faint_bg_color = p.input;
        v.code_bg_color = p.input;
        v.selection.bg_fill = p.selected;
        v.selection.stroke = Stroke::new(1.0_f32, p.accent_text);
        v.hyperlink_color = p.accent_text;
        for widget in [
            &mut v.widgets.noninteractive,
            &mut v.widgets.inactive,
            &mut v.widgets.hovered,
            &mut v.widgets.active,
            &mut v.widgets.open,
        ] {
            widget.rounding = Rounding::same(8.0);
            widget.bg_stroke = Stroke::new(1.0_f32, p.line);
            widget.fg_stroke = Stroke::new(1.0_f32, p.text);
        }
        v.widgets.inactive.bg_fill = p.input;
        v.widgets.inactive.weak_bg_fill = p.input;
        v.widgets.hovered.bg_fill = p.selected;
        v.widgets.hovered.weak_bg_fill = p.selected;
        v.widgets.active.bg_fill = p.selected;
        v.widgets.open.bg_fill = p.selected;
        v.widgets.noninteractive.bg_fill = p.panel;
        // Keep a quiet outline so unchecked checkboxes and text fields remain
        // discoverable; these visuals are shared with more than just buttons.
        for widget in [&mut v.widgets.inactive,&mut v.widgets.hovered,&mut v.widgets.active,&mut v.widgets.open]{widget.bg_stroke=Stroke::new(0.8_f32,p.line);}
        style.spacing.item_spacing = egui::vec2(8.0, 8.0);
        style.spacing.button_padding = egui::vec2(12.0, 7.0);
        style.spacing.interact_size = egui::vec2(34.0, CONTROL_HEIGHT);
        style.spacing.icon_width=16.0;
        style.spacing.icon_spacing=6.0;
        // Reserve a rail outside content; keep hover width and contrast restrained.
        style.spacing.scroll=egui::style::ScrollStyle {
            floating:true,
            bar_width:6.0,
            floating_width:4.0,
            floating_allocated_width:14.0,
            handle_min_length:20.0,
            foreground_color:true,
            dormant_background_opacity:0.0,
            active_background_opacity:0.0,
            interact_background_opacity:0.0,
            dormant_handle_opacity:0.25,
            active_handle_opacity:0.4,
            interact_handle_opacity:0.6,
            ..egui::style::ScrollStyle::solid()
        };
        style
            .text_styles
            .insert(egui::TextStyle::Body, egui::FontId::proportional(BODY));
        style
            .text_styles
            .insert(egui::TextStyle::Button, egui::FontId::proportional(BODY));
        style
            .text_styles
            .insert(egui::TextStyle::Small, egui::FontId::proportional(SMALL));
        style.text_styles.insert(egui::TextStyle::Heading,egui::FontId::proportional(SECTION));
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn themes_have_readable_text_and_distinct_surfaces() {
        for dark in [false, true] {
            let p = palette(dark);
            assert_ne!(p.bg, p.panel);
            assert!((p.text.r() as i32 - p.panel.r() as i32).abs() > 140);
            let ctx = egui::Context::default();
            apply(&ctx, dark);
            assert_eq!(ctx.style().visuals.dark_mode, dark);
            assert_eq!(ctx.style().visuals.override_text_color, Some(p.text));
        }
    }
    #[test]
    fn preferences_survive_restart_with_unicode_location() {
        let dir = std::env::temp_dir().join(format!("agentos-preferences-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("preferences.json");
        let original = Preferences {
            dark: true,
            default_install_dir: "D:\\虚拟电脑\\My Systems".into(),
        };
        original.save_to(&file).unwrap();
        let loaded = Preferences::load_from(&file);
        assert!(loaded.dark);
        assert_eq!(loaded.default_install_dir, original.default_install_dir);
        Preferences {
            dark: false,
            default_install_dir: loaded.default_install_dir,
        }
        .save_to(&file)
        .unwrap();
        assert!(!Preferences::load_from(&file).dark);
    }
}
