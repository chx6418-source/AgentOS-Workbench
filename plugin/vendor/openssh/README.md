# Offline Windows Guest connection component

Microsoft-maintained Win32-OpenSSH `10.4.0.0p1-Preview`, x64 Server MSI.
Upstream explicitly labels this release **Preview / non-production ready**.
It is provided for AgentOS automatic lab VMs when an inbox SSH server is absent.
An existing inbox server is preserved. No Host installation is performed.

Source: https://github.com/PowerShell/Win32-OpenSSH/releases/tag/10.4.0.0p1-Preview

Asset: `OpenSSH-Win64-v10.4.0.0.msi`, 6,889,472 bytes.

SHA256: `788d8643464a01eb63640a2fd746f9ed23d106b5a901a35f88dc8cd40e446ac9`.

On 2026-11-15 the downloaded artifact's Authenticode status was `Valid`, signer
`Microsoft Corporation`, certificate thumbprint
`1D77A9B9E8FE2075D9AD15123257FB90DB0DA4A1`.
The fixed digest and valid Microsoft signature are checked again on the Host
before boot and inside the Guest before installation.

Only `ADDLOCAL=Server /qn /norestart` is used. Configuration restricts the service
to generated public keys and the local QEMU NAT origin. This distribution does
not rely on Windows Update's online FoD acquisition during first logon.
Upstream license text is retained in `LICENSE`; additional component notices
are distributed inside the unchanged upstream installer.
