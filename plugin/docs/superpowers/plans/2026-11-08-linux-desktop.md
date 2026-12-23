# Linux Desktop Implementation Plan

> **For agentic workers:** Use superpowers:executing-plans inline; user explicitly chose direct implementation without further design confirmations.

**Goal:** Existing Debian and newly installed supported Linux offer an Xfce desktop from the workbench.
**Architecture:** Owner-local desktop service manages distro packages and a dedicated unprivileged TigerVNC session. Existing QEMU/SSH and signed viewer provide the transport; UI shows install jobs and reconnect actions.
**Tech Stack:** Node ESM, OpenSSH, systemd, Xfce, TigerVNC, Rust egui.
**Spec:** ../specs/2026-11-08-linux-desktop-design.md

## Global Constraints
- Only Debian 12 / Ubuntu 24.04 QEMU cloud environments; no managed-owner mutation.
- Loopback-only VNC and SSH forwarding, random credentials private to backend/Guest.
- Normal shutdown for this Debian if NAT change requires restart; original Windows untouched.
- 1920×1080 default; ordinary GUI user; existing root SSH retained.
- No Git metadata in this candidate folder; preserve immutable previous ZIPs.

## Review Focus
- Unsupported image or managed ownership must fail before Guest changes.
- Failed apt/service setup must not persist ready state.
- Revoked manage permission must prevent new mutation/viewer launch.
- Desktop job excludes other mutation jobs; retries preserve existing disk/user files.
- Dead SSH tunnel/restarted Guest must allow safe reconnect without exposing secrets.

### Task 1: Backend desktop lifecycle
- [x] Write tests for support, refused ownership, failed install, private loopback connection and prelaunch permission checks; watch RED.
- [x] Add server/linux-desktop.js exposing supportedLinuxDesktop(env), createLinuxDesktopService({registry,backend,canManage,...}) with prepare({id}), start({id,confirm}), open({id}), status/cancel.
- [x] Add explicit native QEMU NAT parameter while retaining isolated default; test both arguments.
- [x] Run desktop tests GREEN. Real Debian install via prepare, inspect package/service readiness and persist state only after validation.

### Task 2: Workbench and install integration
- [x] Test createInstallService Linux desktop opt-in and failure behavior.
- [x] Inject desktop service into UI server; expose Owner-only prepare/open endpoints, job status and mutation exclusion. Install invokes prepare after SSH verification for requested desktop.
- [x] Add native desktop controls, clear resource/network notice, new-install desktop choice and progress. Add meaningful native behavior tests.
- [x] Run Node suite and Rust tests/build. Reload idle engine/native window; inspect actual UI.

### Task 3: Actual acceptance and delivery
- [x] Verify actual Debian 1920×1080 desktop/file manager and native viewer; close/reopen; normal Debian reboot and reconnect.
- [x] Request one fresh read-only whole-change review; fix important findings with regression checks.
- [x] Document actual results/limits, package immutable ZIP, verify all hashes and excluded Guest files. Leave Debian usable and original Windows running.
