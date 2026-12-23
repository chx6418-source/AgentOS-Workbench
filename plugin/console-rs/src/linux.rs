pub fn supported(image: &str) -> bool {
    matches!(image, "qemu-debian-12" | "qemu-ubuntu-24.04")
}

pub fn requested(backend: &str, image: Option<&str>, enabled: bool) -> bool {
    enabled && backend == "qemu" && image.map(supported).unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn desktop_choice_does_not_leak_to_other_backends_or_windows() {
        assert!(requested("qemu", Some("qemu-debian-12"), true));
        assert!(requested("qemu", Some("qemu-ubuntu-24.04"), true));
        assert!(!requested("qemu", Some("qemu-debian-12"), false));
        assert!(!requested("docker", Some("qemu-debian-12"), true));
        assert!(!requested("qemu", Some("qemu-windows-11-eval"), true));
        assert!(!requested("qemu", Some("qemu-fedora-40"), true));
        assert!(!requested("qemu", None, true));
    }
}
