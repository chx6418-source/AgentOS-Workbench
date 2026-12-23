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

## Project layout

The intended distribution separates the desktop workbench, the MCP service, backend adapters, and tests. Backend availability depends on the host operating system and installed virtualization tools.

## Getting started

The repository includes a reusable Rust library in crates/workbench-ui for theme styling and resource display labels. The full desktop application and service are not included yet. Run its unit tests with cargo test --locked --manifest-path crates/workbench-ui/Cargo.toml.

For future source-based development, expect to need Node.js for the service and Rust for the native desktop console. Individual virtualization backends may require additional host tools and operating system support.

## Project status

The repository is being prepared for independent maintenance. Feature descriptions describe the project design. Availability in this repository will be documented alongside the source and tested releases.

## Contributing

Issues and documentation feedback are welcome. When reporting a problem, include the host OS, the operation you tried, and the relevant version. Remove personal information from logs before sharing them.

## License

See [LICENSE](LICENSE) for the GNU Affero General Public License, version 3.