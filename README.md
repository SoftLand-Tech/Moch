# Moch

**Moch — your agent runs on your phone. Your model is your choice.**

An open-source AI workspace with Hermes built in and OpenCode inside a bundled Alpine Linux guest (Ubuntu 24.04 and Debian 12 available as downloads). No Moch account, relay or remote gateway required.

[![Current CI beta: 1.0.53-beta.13, versionCode 68](https://img.shields.io/badge/dev-1.0.53--beta.13-8250DF)](https://github.com/SoftLand-Tech/Moch/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![Platform: Android](https://img.shields.io/badge/platform-Android-3DDC84)](https://moch.softland.tech/Moch.apk)

**[Download the current beta](https://moch.softland.tech/Moch.apk)** · [Setup guide](https://moch.softland.tech/setup.html) · [Build history and checksums](https://github.com/SoftLand-Tech/Moch/releases)

## Local-first, honestly

Local-first means the agent and your workspace live on the phone. Hosted models, OpenCode's free hosted models, downloads, OTA updates, web browsing and optional services can still use the internet. Connect a local model for on-device inference.

The standard current CI path boots an embedded loopback gateway on the phone. It does not need a Moch account, a Moch relay or a remote gateway. Model providers are a separate choice: they may require their own accounts, API keys or payment. No local model weights are bundled.

## What changed in 1.0.53-beta.13 (versionCode 68)

This build replaces the old Chaquopy/embedded-CPython Android bridge with the Rust JNI runtime and fixes the slow, misleading startup paths in both thinkers:

- **Rust JNI runtime:** the APK packages a cross-compiled `libmoch_runtime.so` (`app/rust-runtime`) that supervises the Moch Linux/proot guest, the Hermes gateway, OpenCode, terminal sessions, the local browser/MCP bridge and the local gateway. Gradle now builds the Rust target and packages the guest Hermes app bundle and the Alpine guest bundle before assembling the APK.
- **OpenCode is independent of Hermes:** the thinker choice is mirrored to native `SharedPreferences`, so `Application.onCreate` skips booting the Hermes gateway when OpenCode is selected. OpenCode chats use stored local session IDs (`oclocal:*`) and direct HTTP/SSE to `127.0.0.1:4096`; projects and the Personal workspace are locally persisted state, with no Hermes `session.create`/`session.resume` dependency. A failed switch to Moch leaves OpenCode selected and running.
- **Moch runtime setup is explicit and visible:** onboarding, choosing Moch, finishing setup and Settings → Reconnect provision the Hermes Python environment through the normal Moch Linux shell (`linuxExec`). The setup installs missing `python3`, `pip`, `venv`, `bash` or `ripgrep` as needed, installs the bundled `requirements-guest.txt`, verifies imports and then starts the gateway on `127.0.0.1:9119`. Failures surface the actual `apk`/`pip` output instead of a generic "runtime not installed" loop.
- **Fast later boots:** a host-side venv-ready marker (keyed to the bundled requirements hash, with a legacy `site-packages/fastapi` fallback) and host-side file checks avoid spawning proot just to probe packages on every launch. The supervisor reports a real error and waits for explicit setup instead of silently spawning a missing interpreter.
- **Fresh APK install required:** because the native runtime changed, automatic OTA publishing is disabled for this migration (the workflow only publishes OTA on an explicit manual `publish_ota` dispatch). Install the new APK.

## Set up on your phone

1. **Download the current beta.** Use the button above, or choose a current `ci-*` pre-release from [GitHub Releases](https://github.com/SoftLand-Tech/Moch/releases). The current development build is **1.0.53-beta.13, versionCode 68**. Install it as a fresh APK; OTA publishing is disabled for this migration.
2. **Open the app and choose an environment.** Alpine 3.22 is the default **Moch Linux** guest — a little Linux computer inside the app whose whole tree ships in the APK, so it installs with no downloads. Ubuntu 24.04 and Debian 12 are available as downloads. Both thinkers (Moch and OpenCode) run inside the guest. Moch's Python app bundle ships in the APK, and its Python dependencies are installed into the guest during explicit Moch setup, which needs the internet for package downloads.
3. **Choose a thinker.** A thinker is the brain that answers. **Moch (Hermes)** is the default. **OpenCode** is an optional coding-agent thinker that Moch downloads from [opencode.ai](https://opencode.ai) into Moch Linux on first selection.
4. **Connect a provider or local model.** Hermes can use a hosted provider with your key or a compatible local endpoint. OpenCode can use its free hosted models, another hosted provider or a local model. OpenCode's free hosted models need no key or account, but they use the network.
5. **Finish the About you steps**, then review notification and battery settings and start chatting.

Expo Go is not equivalent to the current CI beta APK: its native embedded-runtime bridge is unavailable. No iOS release is currently offered.

## Choose your thinker

### Moch (Hermes): the default

Hermes is packaged in the APK and runs inside Moch Linux under the Rust JNI supervisor. It provides the broader Moch feature set: chat, projects, Fleet/bots, Crew, Automations, Skills, Connectors, Terminal, Browser and Inbox. The first explicit setup (onboarding, choosing Moch, or Settings → Reconnect) provisions its Python environment through the guest shell; later launches use the host-side venv-ready fast path.

### OpenCode: optional inside Moch Linux

OpenCode runs inside the Moch Linux guest — Alpine 3.22 by default, installed offline from the APK, with its own on-device control plane at `127.0.0.1:4096`. It is a selectable thinker, **not the default** and **not the official OpenCode app**. It is integrated rather than bundled in the APK; Moch downloads it into Moch Linux on first use.

Selecting OpenCode persists the thinker choice natively and skips booting the Hermes gateway. OpenCode chats use stored local session IDs and direct HTTP/SSE; projects and the Personal workspace are locally persisted, without depending on Hermes session APIs.

OpenCode mode keeps Chat, Projects/OpenCode sessions, Terminal, Browser and Settings. Hermes-only surfaces such as Fleet, Crew, Automations, Skills, Connectors and Inbox are hidden. If setting up Moch fails while switching, OpenCode remains selected and running.

Existing chats keep the thinker they were created with. Switching thinker affects new chats.

## Current build and stable release

- **Current development build:** **1.0.53-beta.13, versionCode 68**. This is the Rust JNI runtime migration: OpenCode is decoupled from Hermes gateway startup, Moch runtime provisioning is explicit and visible, and later Moch boots use the host-side venv fast path. CI publishes Android APKs as pre-releases, and the website's `/Moch.apk` points to the current beta. Automatic OTA publishing is disabled for this migration; install the new APK.
- **Stable release:** **v1.0.0** is a legacy linked/relay-only build. It does not contain the embedded runtime or OpenCode. Do not present it as the current local-first download.
- **Beta status:** current CI features can change between builds. Check the release notes for the exact build you install.

## Features

- **Rust JNI runtime** — cross-compiled `libmoch_runtime.so` supervises the Moch Linux guest, Hermes gateway, OpenCode, terminal and local browser/MCP bridge instead of the old embedded CPython/Chaquopy layer.
- **Explicit, recoverable Moch provisioning** — setup through the real guest shell shows returned `apk`/`pip` errors, installs missing Python tooling, checks imports and then starts the gateway; the venv-ready marker keeps later launches fast.
- **Standalone OpenCode path** — native thinker preference skips Hermes boot, local session/project storage replaces Hermes session dependencies, and OpenCode stays alive if a switch to Moch fails.
- **Streaming chat with thinking and tool activity** — replies, reasoning blocks, approvals and session history, with details that vary by thinker.
- **Projects and multiple sessions** — keep conversations and project working directories together.
- **Terminal tabs and Moch Linux** — a Linux guest under proot inside the app (Alpine 3.22 bundled by default; Ubuntu 24.04 and Debian 12 as downloads), with package installation, compilers and servers available on-device.
- **Browser control and human takeover** — the agent can work in the visible browser while you keep control.
- **Hermes-only automation surfaces** — Fleet/bots, Crew, Automations, Skills, Connectors and Inbox are hidden in OpenCode mode.
- **Four app languages** — English, Arabic with RTL, Chinese and French.
- **Local notifications and OTA JavaScript updates** — local notification delivery depends on the runtime or process surviving; OTA and other network features still use the internet. Automatic OTA publishing is paused for this Rust migration; future JS-only updates can still be published manually.

## What is in the repository

| Path | What it is |
| --- | --- |
| [`app/`](app/) | The Expo 57 React Native Android app, Rust JNI runtime (`app/rust-runtime`), packaged Hermes guest Python runtime and vendored Hermes tree, Kotlin bridge to the Rust JNI, Moch Linux/proot environment and optional OpenCode integration. |
| [`desktop/`](desktop/) | An experimental **Hermes-only** desktop workspace with its own local control plane. It does not integrate OpenCode. |
| [`embedded/`](embedded/) | Design notes and historical milestone reports for the embedded runtime and Moch Linux. |
| [`moch-link/`](moch-link/) | Legacy installer for linking an existing Hermes install to the stable-v1.0.0 relay path. |
| [`relay/`](relay/) | Legacy remote WebSocket relay used by stable-v1.0.0 linked setups. It is not part of the standard current CI path. |
| [`docs/`](docs/) | Static website source, served at [moch.softland.tech](https://moch.softland.tech). |

## Development

The Android app uses Node.js and npm. Expo SDK 57's documented runtime is Node 22.13.x.

```sh
cd app
npm install
npm run typecheck
npm run lint
npm test            # protocol tests against a fake gateway
cd rust-runtime && cargo test --locked
```

The release APK build also needs the Android NDK `27.1.12297006` and the Rust target `aarch64-linux-android`; Gradle runs `buildRustRuntime`, packages the Hermes guest runtime and builds the bundled Alpine guest before assembling. The website in `docs/` is static HTML/CSS/vanilla JavaScript with no build step; verify it with `python3 scripts/check_site.py`. The served installer at [`docs/install.sh`](docs/install.sh) must stay byte-identical to [`moch-link/install.sh`](moch-link/install.sh). See [`app/README.md`](app/README.md) for app scripts, legacy gateway compatibility and test requirements.

## Legacy stable v1.0.0: moch-link and QR pairing

This section is only for the stable **v1.0.0** linked/relay-era setup. Current CI builds run on-device and do not use this QR flow.

1. On the Linux machine that already runs Hermes:

   ```sh
   curl -fsSL https://moch.softland.tech/install.sh | bash
   ```

   `moch-link` does not install, configure or modify Hermes. It reads the serve token, starts `hermes serve` if needed, dials the legacy remote relay outbound and prints a pairing QR. You need `node` and `npm` on PATH.

2. On your phone, download **Moch 1.0.0** from the [stable v1.0.0 release](https://github.com/SoftLand-Tech/Moch/releases/tag/v1.0.0). This is the legacy APK, not the current local-first beta.

3. Scan the QR printed by the installer. To print it again, run `bash install.sh qr` in the `moch-link` directory.

The legacy relay carries traffic between the phone and the machine and stores registration token hashes. It is a network hop, not a no-network setup, and it is retired from the current product path. Historical instructions and environment overrides remain in [`moch-link/README.md`](moch-link/README.md); self-hosted relay instructions remain in [`relay/README.md`](relay/README.md).

If you are rebuilding a stable-era machine from scratch, first install Hermes from its upstream project:

```sh
curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash
```

Then run `hermes` once to configure its provider and tools, and use the legacy `moch-link` command above. The [setup guide](https://moch.softland.tech/setup.html) also keeps legacy instructions separate from the current on-device path.

## Credits and license

- The Moch app and this repository's packaging are **MIT, © 2026 Mamoun Hisham** — see [LICENSE](LICENSE).
- Moch integrates [Hermes](https://github.com/NousResearch/hermes-agent) by Nous Research (MIT).
- OpenCode is a separate optional project from [opencode.ai](https://opencode.ai); Moch is not the official OpenCode app.

Issues and pull requests are welcome.
