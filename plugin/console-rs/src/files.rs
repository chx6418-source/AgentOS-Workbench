// Native Owner dialogs. All scripts and filters are fixed; paths travel only via environment.
use std::os::windows::process::CommandExt;
use std::os::windows::ffi::OsStringExt;
use std::ffi::OsString;
use std::path::PathBuf;
use std::process::Command;

fn picker_command() -> Result<Command, String> {
    // Launchers can supply a minimal PATH. Ask Windows for its system directory
    // instead of searching PATH or trusting an overridden SystemRoot variable.
    let mut buffer = vec![0_u16; 32768];
    let length = unsafe { windows_sys::Win32::System::SystemInformation::GetSystemDirectoryW(buffer.as_mut_ptr(), buffer.len() as u32) } as usize;
    if length == 0 || length >= buffer.len() {
        return Err(format!("无法定位 Windows 文件选择器组件：{}", std::io::Error::last_os_error()));
    }
    let executable = PathBuf::from(OsString::from_wide(&buffer[..length]))
        .join("WindowsPowerShell").join("v1.0").join("powershell.exe");
    if !executable.is_file() {
        return Err(format!("Windows 文件选择器组件不存在：{}；可直接粘贴完整路径", executable.display()));
    }
    Ok(Command::new(executable))
}

pub fn choose(kind: &str, initial: &str) -> Result<Option<String>, String> {
    let dialog_script = if kind == "install" || kind == "default" || kind == "android-sdk" {
        r#"Add-Type -AssemblyName System.Windows.Forms; [Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); $d=[System.Windows.Forms.FolderBrowserDialog]::new(); $d.Description='选择虚拟电脑安装位置'; $d.SelectedPath=$env:AGENTOS_PICKER_INITIAL; if($d.ShowDialog() -eq 'OK'){[Console]::Write($d.SelectedPath)}; $d.Dispose()"#
    } else {
        r#"Add-Type -AssemblyName System.Windows.Forms; [Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); $d=[System.Windows.Forms.OpenFileDialog]::new(); $d.Title='选择系统镜像'; $d.Filter=$env:AGENTOS_PICKER_FILTER; $d.CheckFileExists=$true; if(Test-Path -LiteralPath $env:AGENTOS_PICKER_INITIAL -PathType Container){$d.InitialDirectory=$env:AGENTOS_PICKER_INITIAL}; if($d.ShowDialog() -eq 'OK'){[Console]::Write($d.FileName)}; $d.Dispose()"#
    };
    let owner_script = "Add-Type -ReferencedAssemblies System.Windows.Forms -TypeDefinition 'using System; using System.Windows.Forms; public sealed class AgentOSDialogOwner : IWin32Window { public IntPtr Handle { get; private set; } public AgentOSDialogOwner(IntPtr handle) { Handle = handle; } }'; $owner=[AgentOSDialogOwner]::new([System.Diagnostics.Process]::GetProcessById([int]$env:AGENTOS_PICKER_OWNER_PID).MainWindowHandle); ";
    let script = dialog_script.replace(
        "if($d.ShowDialog()",
        &format!("{owner_script}if($d.ShowDialog($owner)"),
    );
    let filter = if kind == "mobile-app" {
        "Android 应用 (*.apk)|*.apk"
    } else if kind == "ios-key" || kind == "ios-known" {
        "连接文件 (*.*)|*.*"
    } else if kind == "iso" {
        "ISO 镜像 (*.iso)|*.iso"
    } else {
        "云镜像 (*.qcow2;*.img)|*.qcow2;*.img|所有文件 (*.*)|*.*"
    };
    let result = picker_command()?
        .args(["-NoProfile", "-STA", "-Command", &script])
        .env("AGENTOS_PICKER_OWNER_PID", std::process::id().to_string())
        .env("AGENTOS_PICKER_INITIAL", initial)
        .env("AGENTOS_PICKER_FILTER", filter)
        .creation_flags(0x0800_0000)
        .output()
        .map_err(|e| format!("无法打开文件选择器：{e}"))?;
    if !result.status.success() {
        return Err("文件选择器未能打开；可直接粘贴完整路径".into());
    }
    let value = String::from_utf8_lossy(&result.stdout)
        .trim()
        .trim_start_matches('\u{feff}')
        .to_string();
    Ok(if value.is_empty() { None } else { Some(value) })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn picker_launches_when_parent_has_no_powershell_on_path() {
        let mut command = picker_command().expect("Windows system picker component exists");
        assert!(std::path::Path::new(command.get_program()).is_absolute(), "picker depends on inherited PATH: {:?}", command.get_program());
        let output = command.env_remove("PATH")
            .args(["-NoProfile", "-NonInteractive", "-Command", "[Console]::Write('agentos-picker-probe')"])
            .creation_flags(0x0800_0000).output().expect("system PowerShell must start without PATH lookup");
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        assert_eq!(output.stdout, b"agentos-picker-probe");
    }
}
