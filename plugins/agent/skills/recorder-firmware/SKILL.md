---
name: recorder-firmware
description: Build, check and publish the dictaphone firmware (repository vichnyi-myzuka/recorder, ESP32-S3, Rust). Use after changing firmware code there, or when the owner asks to build, test, flash, upload or release the firmware.
---

This VM has no ESP toolchain: do not install one. The `recorder-build` script of this skill sends your code to a separate builder through the owner's worker and streams its log. Run it inside the recorder checkout:

```sh
sh "${CLAUDE_SKILL_DIR}/recorder-build.sh" [--publish | --publish-dirty | --status <job>]
```

Below, `recorder-build` means this command.

- `recorder-build`: build plus checks (`cargo build --release`, stack check, tests, image). Uncommitted changes are included. Run it before you say firmware work is done, and fix what it reports. A normal build has exactly one linker warning (RWX); any other warning is new and must be fixed.
- `recorder-build --publish`: the same, then signs and publishes to the OTA server. It needs a clean working tree: commit first.
- `recorder-build --publish-dirty`: publishes including uncommitted changes, for a test on the device.

The board installs only a build number higher than the one it runs (number = `git rev-list --count HEAD`), so for repeated tests commit each change and use `--publish`. You cannot see the device or flash it over USB: the owner installs a published build in Settings → Firmware and reports back. Say "built and published" with the version and build number, not "works".

**Publish only when the owner explicitly asks for it** ("publish", "upload", "flash it", "залий", "опублікуй"). Finishing a task or a green build is not a request to publish. When the build is green, say it is ready and offer to publish.

A cold build takes many minutes, longer than one Bash call may last: run the command in the background and read its output. If it was interrupted, continue with `recorder-build --status <job>` (the job id is printed at the start) instead of starting again. "busy" means another build is running: wait and retry. If the command cannot reach the worker or answers 403, tell the owner; do not look for another way to publish. The firmware secrets (`endpoints.toml`, signing key) live only in the builder: never request, print or commit them.
