# Moch Android app

**Moch — your agent runs on your phone. Your model is your choice.**

**Website:** <https://moch.softland.tech>

Moch is an open-source Android AI workspace built with Expo 57 and React Native. Both thinkers run on the phone inside the bundled Moch Linux guest: Hermes is the packaged default runtime, and OpenCode is optional alongside it. Alpine 3.22 is the default guest and installs offline; Ubuntu 24.04 and Debian 12 are optional downloads. The standard current CI path needs no Moch account, Moch relay or remote gateway.

The current development build is **1.0.53-beta.13, versionCode 68**. Stable **v1.0.0** is a legacy linked/relay-only build without the on-device runtime or OpenCode. This migration build requires a fresh APK install; automatic OTA publishing is disabled for it.

The canonical product contract is in [`PRODUCT.md`](../PRODUCT.md). For the first-run walkthrough, see the [repository README](../README.md) or the [setup guide](https://moch.softland.tech/setup.html).

## How the current app runs

- **Rust JNI runtime:** `app/rust-runtime` builds `libmoch_runtime.so` for Android arm64. It replaces the old Chaquopy/embedded-CPython bridge and supervises the Moch Linux/proot guest, the Hermes gateway, OpenCode, terminal sessions, the local browser/MCP bridge and the local gateway. Gradle's `preBuild` runs `buildRustRuntime`, packages the guest Hermes runtime and builds the bundled Alpine guest.
- **Hermes is the default, packaged thinker.** The APK includes the Hermes guest Python app (`scripts/package-hermes-runtime.sh`). Moch starts a Hermes control plane and loopback gateway (`127.0.0.1:9119`) on the phone inside Moch Linux; it is not only a client for a machine elsewhere.
- **Moch setup is explicit.** Onboarding, choosing Moch and Settings → Reconnect provision the Hermes Python environment through the normal guest shell (`linuxExec`): install missing `python3`/`pip`/`venv`/`bash`/`ripgrep`, install the bundled `requirements-guest.txt`, verify imports and start the gateway. Real `apk`/`pip` failures are shown to the user. After provisioning, a host-side venv-ready marker and file checks skip expensive proot probes on later launches.
- **OpenCode is optional and standalone.** Moch downloads OpenCode from [opencode.ai](https://opencode.ai) into Moch Linux on first selection, then serves it at `127.0.0.1:4096`. The thinker choice is mirrored to native `SharedPreferences`, so app startup skips the Hermes gateway when OpenCode is selected. OpenCode chats use local stored IDs (`oclocal:*`) and direct HTTP/SSE; projects and the Personal workspace are local persisted state without Hermes `session.create`/`resume`. OpenCode is not the default thinker and Moch is not the official OpenCode app.
- **You choose the model provider.** Connect a hosted provider or a compatible local model endpoint. Provider accounts, keys and charges are separate from Moch.
- **Stable v1.0.0 keeps the legacy linked flow.** The stable-era QR and WebSocket gateway instructions are documented below for existing v1.0.0 users; current CI builds use the on-device path.

### Network truth

Local-first means the agent/control plane and your workspace live on the phone. Hosted models, OpenCode's free hosted models, Linux/OpenCode downloads, package installation, model catalogs, OTA updates, Expo/FCM push registration, web browsing, web search, remote MCP servers and terminal commands may use the internet. No local model weights are bundled.

OpenCode's free hosted models need no key or account, but they are hosted rather than on-device. Connect a local model for on-device inference.

## First run

1. **Environment:** Alpine 3.22 is the default Moch Linux guest and installs offline from the APK — no downloads. Ubuntu 24.04 and Debian 12 install by download. Both thinkers (Moch and OpenCode) run inside the guest. Moch's Python app bundle is in the APK; its Python dependencies are installed into the guest during explicit Moch setup, which needs network for package downloads.
2. **Thinker:** choose **Moch (Hermes)**, the default, or **OpenCode**, the optional coding-agent thinker. Switching to OpenCode persists the choice natively and skips the Hermes gateway; a failed switch to Moch keeps OpenCode selected and running.
3. **Providers:** configure Hermes or OpenCode with a hosted provider or local model.
4. **About you:** finish the profile, notification and battery-permission steps.

Existing chats keep the thinker they were created with. Switching thinker affects new chats.

## Features

### Shared product surfaces

- Streaming chat with thinking and tool activity, subject to thinker differences.
- Projects, multiple sessions, session history and project working directories.
- Terminal tabs and browser control with human takeover.
- Provider/model selection and local notifications.
- English, Arabic with RTL, Chinese and French.
- OTA JavaScript updates and Android CI APK releases. Automatic OTA publishing is disabled for the Rust runtime migration; install the fresh APK.

### Rust runtime migration in this beta

- Cross-compiled Rust JNI runtime (`libmoch_runtime.so`) supervises Moch Linux, Hermes, OpenCode, terminal and local browser/MCP work.
- Host-side venv-ready marker and binary-path checks keep later Moch and OpenCode boots fast without spawning proot just to probe.
- Moch provisioning runs visibly through `linuxExec` and reports actual `apk`/`pip` output; Settings → Reconnect always provisions before connecting.
- OpenCode project/session state is local in no-gateway mode (`oclocal:*` IDs) and the Personal project is always available in OpenCode mode.

### Hermes-only surfaces

Hermes mode adds Fleet/bots, Crew, Automations, Skills, Connectors and Inbox. These surfaces are hidden in OpenCode mode. Local automation notifications depend on the runtime or process surviving; they are not guaranteed after the system stops it.

### OpenCode limits

OpenCode mode keeps Chat, Projects/OpenCode sessions, Terminal, Browser and Settings.

## Requirements

- For the current local-first experience, use the current CI beta APK or a native Android development build.
- For source development: Node.js and npm. Expo SDK 57's documented runtime is Node 22.13.x. The release APK build also needs Rust with the `aarch64-linux-android` target and Android NDK `27.1.12297006`.
- A hosted model provider or compatible local model endpoint for inference.
- The Linux guest is required for both thinkers — Alpine 3.22 is the default and installs offline from the APK; Ubuntu 24.04 and Debian 12 are optional downloads. Moch's first explicit setup installs its Python dependencies and needs network for those package downloads.

No iOS release is currently offered.

### Expo Go is not the current beta app

Expo Go cannot provide the native embedded-runtime bridge. It may load parts of the interface, but it is not equivalent to the current CI beta APK and must not be used to verify the current local-first runtime. Use `npx expo run:android` or a CI APK for that.

Release builds require `android/keystore.properties` with `storeFile`, `storePassword`, `keyAlias` and `keyPassword`. Keep the keystore outside the repository. Debug builds use the standard Android debug keystore; EAS builds inject their own signing credentials.

## Development

```sh
npm install
npm start
npx expo run:android   # native development build
npm run web            # browser preview; not the embedded-runtime release path
```

### Main scripts

| Script | What it does |
| --- | --- |
| `typecheck` | TypeScript checks for the app and scripts projects. |
| `lint` | ESLint checks. |
| `test` | Protocol tests against a fake v7 gateway; no live server needed. |
| `test:imports` | Loads the app's module graph in a test harness. |
| `test:chatlist` / `test:slash` / `test:interactive` | Offline sidebar, command and picker tests. |
| `test:gateway-logic` / `test:pairing` / `test:relay` | Offline gateway, pairing and transport tests. |
| `test:session-recovery` | Offline session-recovery tests. |
| `test:live` / `test:order` | Live suites that require a reachable Hermes gateway. |
| `verify` | Full gate, including live suites; not a docs/site verification command. |
| `pair` / `watch` | Legacy gateway pairing and remote-push helpers. |

For an offline contribution check:

```sh
npm run typecheck
npm run lint
npm run test
npm run test:gateway-logic
npm run test:pairing
npm run test:relay
npm run test:session-recovery
(cd rust-runtime && cargo test --locked)
```

The release build compiles the Rust runtime and bundles the guest assets; see `.github/workflows/android-apk.yml` for the CI steps (Node 22, Java 17, Rust `aarch64-linux-android`, NDK `27.1.12297006`, `assembleRelease`). Website changes are verified from the repository root with `python3 scripts/check_site.py`.

The live suites read the dashboard token from `~/.config/hermes-serve.env` and connect to `ws://127.0.0.1:9119`. They create and delete their own sessions. See the script sources before running them against a gateway you care about.

## Legacy gateway compatibility: stable v1.0.0

This section preserves the linked/relay-era setup for existing Hermes machines. It is not required by current CI builds, which boot the embedded on-device gateway.

The app speaks Hermes gateway JSON-RPC **v7** over `ws(s)://<gateway-host>:<port>/api/ws`, plus the dashboard REST audio endpoints. Pairing needs an address, a dashboard session token and a TLS choice.

The token convention used by the repository's helpers is `~/.config/hermes-serve.env` on the gateway host:

```sh
HERMES_DASHBOARD_SESSION_TOKEN=<token>
```

The same token authenticates the WebSocket query parameter and the `X-Hermes-Session-Token` REST header. Pass the real gateway port explicitly; helper defaults differ.

### Print a legacy pairing QR

```sh
# LAN (plain ws):
./scripts/hermes-pair.sh --host <gateway-host> --port <gateway-port> --token <token>

# Tailnet or public host (wss):
./scripts/hermes-pair.sh --host <gateway-host> --port <gateway-port> --token <token> --tls
```

The helper reads `HERMES_DASHBOARD_SESSION_TOKEN` or `HERMES_TOKEN` when `--token` is omitted. It prints the connection summary, `hermes://connect` link and manual values. An ASCII QR appears when `qrcode` or `qrencode` is available.

On **stable v1.0.0**, open Moch and scan the QR, paste the `hermes://connect` link or enter the host, token and TLS setting manually. This QR/paste/manual pairing flow is for stable v1.0.0, not current CI builds. Pairing tokens are stored with `SecureStore`, with an AsyncStorage fallback where SecureStore is unavailable.

### Away from home Wi-Fi

A legacy linked gateway must be reachable from the phone. Use the machine's LAN address on the same network, or a VPN/tailnet with TLS away from home. The remote WebSocket relay used by stable v1.0.0 is a separate retired product path; see [`../moch-link/README.md`](../moch-link/README.md) and [`../relay/README.md`](../relay/README.md).

### Local alerts and optional remote push

Local alerts cover approvals, questions and replies while the runtime/process and connection survive in the background. They are not an app-killed delivery guarantee, and they do not require a gateway watcher.

Current builds still register an Expo/FCM push token. That registration is separate from local alerts and does not make the watcher below part of the current on-device path.

The watcher flow is legacy linked-gateway infrastructure for optional remote delivery when the app is closed. It requires an EAS-linked build and push credentials, plus a watcher on the gateway machine:

```sh
./scripts/hermes-push-watch.sh \
  --host 127.0.0.1:<gateway-port> \
  --token <token> \
  --push-token 'ExponentPushToken[xxxx]'
```

The watcher polls the gateway's replay ring and forwards events through Expo Push. Its default port is `9119`; pass the real gateway address.

## Source layout

- `app/` contains Expo Router routes.
- `src/` contains gateway, chat, session, model, voice, pairing and notification logic.
- `src/protocol/` contains the v7 JSON-RPC/WebSocket client.
- `android/` contains the Kotlin bridge to the Rust JNI runtime (`HermesBridgeModule`, `MochNative`), runtime lifecycle wiring and browser relay.
- `rust-runtime/` contains the Rust JNI runtime: Linux/proot environment, Hermes supervisor, OpenCode supervisor, terminal, local gateway, browser MCP and state.
- `python-runtime/` contains the guest Python runtime (`moch/`) and tests; the Hermes app bundle is packaged into the APK for the guest.
- `hermes-src/` contains the vendored Hermes tree.
- `scripts/` contains development, pairing and test helpers; repository-level scripts package the guest Hermes and Alpine bundles.
- `plugins/` contains Expo config plugins, including the Android release/signing and NDK handling.

## License

[MIT](LICENSE)
