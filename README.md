# AgentOS Workbench

A virtual machine workbench for AI agents and developers.

AgentOS Workbench brings virtual machine provisioning, lifecycle management, desktop interaction, and resource monitoring into a common workspace. It is designed to expose these operations to agents through the Model Context Protocol (MCP), while also providing a desktop workbench for people.

[中文介绍](README.zh-CN.md)

## What it is for

- **Environment provisioning** — prepare operating system environments for development and testing.
- **Virtual machine management** — start, stop, inspect, and organize environments from one workbench.
- **Desktop interaction** — access graphical guest desktops for tasks that need a visual interface.
- **Resource monitoring** — inspect available runtime measurements such as CPU and memory usage.
- **Agent integration** — use an MCP interface to connect compatible agent clients to workbench operations.

## Repository contents

- `plugin/` — the AgentOS 2.0 MCP plugin source: a zero-dependency Node.js service, CLI and installers, tests, contracts, design and acceptance documents, and the native Rust/egui console in `plugin/console-rs/`. The service supports WSL2, Docker, QEMU, Android and iOS backends, including Windows and Linux guest helpers.
- `crates/workbench-ui/` — a reusable Rust library of workbench appearance and resource display helpers.

The local release package also contains a compiled `AgentOSConsole.exe` and pinned third-party runtime components under `plugin/vendor/` (the Win32-OpenSSH server installer, QXL display driver files and the TigerVNC viewer). These release binaries are intentionally not tracked in this source repository; only the vendor README and license notices are included. Windows guest automation and the desktop viewer require the pinned artifacts described in those notices.

## Getting started

Use Node.js 18 or newer for the MCP service, CLI, installers and test suite. A Rust toolchain is required for the native console.

```bash
# Node.js service and plugin tests (no npm install needed)
node plugin/test/run.mjs

# Native desktop console
cargo test --locked --manifest-path plugin/console-rs/Cargo.toml

# Reusable workbench-ui helpers
cargo test --locked --manifest-path crates/workbench-ui/Cargo.toml
```

The Node suite includes checks for the pinned release components that are not tracked here; on a source-only checkout those checks report the missing vendor artifacts. The remaining tests are self-contained. The full release packager in `plugin/scripts/package.mjs` also expects `AgentOSConsole.exe` and the vendor payload to be placed beside the source before it can build an installable package.

## Project status

This is the initial public source snapshot of the AgentOS 2.0 workbench implementation. Virtualization backend availability depends on the host operating system and installed tools (for example WSL, Docker, QEMU, Android SDK or a Mac for the iOS simulator). The documents under `plugin/docs/` record the implemented boundaries and the environments in which each path was tested.

## Contributing

Issues and documentation feedback are welcome. When reporting a problem, include the host OS, the operation you tried, and the relevant version. Remove personal information and local paths from logs before sharing them.

## License

The repository-level license text in `LICENSE` is the GNU Affero General Public License, version 3. The plugin snapshot declares GPL-3.0-only in `plugin/package.json`, `plugin/cetamesh.plugin.json` and `plugin/LICENSE`; third-party components under `plugin/vendor/` retain their own notices and licenses. Review the applicable license for each component before redistributing or deploying it.
