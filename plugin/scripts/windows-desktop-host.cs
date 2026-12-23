using System;
using System.Diagnostics;
using System.IO;

// GUI-subsystem launcher: no terminal window is created or attached.
// The child retains the ordinary interactive user's token and session.
public static class AgentOSDesktopHost {
    public static int Main() {
        try {
            string root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "AgentOS");
            string script = Path.Combine(root, "session.ps1");
            if (!File.Exists(script)) return 2;
            string shell = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "WindowsPowerShell", "v1.0", "powershell.exe");
            var start = new ProcessStartInfo {
                FileName = shell,
                Arguments = "-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File \"" + script + "\"",
                WorkingDirectory = root,
                UseShellExecute = false,
                CreateNoWindow = true
            };
            using (var child = Process.Start(start)) {
                child.WaitForExit();
                return child.ExitCode;
            }
        } catch { return 1; }
    }
}
