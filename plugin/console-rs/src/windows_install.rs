pub fn options(enabled: bool, index: &str, locale: &str) -> Result<serde_json::Value, &'static str> {
    if !enabled { return Ok(serde_json::json!({"windowsAutomatic":false})); }
    let number = index.trim().parse::<u32>().map_err(|_| "Windows 镜像序号请输入 1–100")?;
    if !(1..=100).contains(&number) { return Err("Windows 镜像序号请输入 1–100"); }
    if !["zh-CN", "en-US"].contains(&locale) { return Err("请选择与 ISO 一致的语言"); }
    Ok(serde_json::json!({"windowsAutomatic":true,"windowsImageIndex":number,"windowsLocale":locale}))
}

#[cfg(test)]
mod tests {
    #[test]
    fn manual_install_does_not_send_automatic_options() {
        assert_eq!(super::options(false,"invalid", "invalid").unwrap(),serde_json::json!({"windowsAutomatic":false}));
    }
    #[test]
    fn invalid_edition_is_rejected_before_creating_a_disk() {
        for index in ["", "0", "101", "one", "1.5"] { assert!(super::options(true,index,"zh-CN").is_err()); }
        assert_eq!(super::options(true," 2 ","en-US").unwrap()["windowsImageIndex"],2);
    }
}
