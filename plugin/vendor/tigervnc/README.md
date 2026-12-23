# TigerVNC 1.16.2 portable viewer

Unmodified official `vncviewer64-1.16.2.exe` for Windows x64. TigerVNC is a separate program licensed under GPL-2.0-or-later; see `LICENCE.TXT` and upstream source notices for dependencies and additional terms.

- Project: https://tigervnc.org/
- Release: https://github.com/TigerVNC/tigervnc/releases/tag/v1.16.2
- Official Windows binary: https://sourceforge.net/projects/tigervnc/files/stable/1.16.2/vncviewer64-1.16.2.exe/download
- Corresponding upstream source: https://github.com/TigerVNC/tigervnc/archive/refs/tags/v1.16.2.tar.gz
- Source releases / build documentation: https://github.com/TigerVNC/tigervnc/tree/v1.16.2
- SHA-256: `58396d99556026da6b906c9ed51ad6cb5c840cc3fb65e53653c52ca5a80bfad9`
- Authenticode checked locally: Valid; Open Source Developer, Brian Hinz.

The runtime checks the pinned binary hash before execution. It connects only to the owned VM's authenticated loopback channel; both clipboard directions are disabled. Credentials pass through the child process environment and are never placed in command-line arguments or public API responses.
