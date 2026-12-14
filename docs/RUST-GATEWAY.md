# Moch gateway — wire contract (slice 1)

Status: the contract for the first slice. The implementation commits are
reviewed against this file; change it here first.

## Why

The phone app dials Hermes' own gateway socket (`ws://127.0.0.1:9119/api/ws`)
for every JSON-RPC call and every chat event. That makes Hermes the app's
backbone: "online" means the Hermes socket is open, and Moch has no server of
its own (its `moch.*` RPCs are registered inside Hermes' method table).

The Moch gateway is a Rust server, in-process with the app's native runtime,
that becomes the app's ONE socket. In this slice it is a transparent proxy:
every request, response, event and server-to-client question passes through
unchanged, so nothing user-visible changes. Moch just owns the socket, and
gains a place to answer methods itself.

Out of scope here (later slices): owning sessions and projects, the OpenCode
bridge, REST (`/api/...`) traffic, and staying usable while Hermes is down.

## Topology

```
phone app ──ws://127.0.0.1:<mochPort>/api/ws──▶ Moch gateway (Rust, app process)
                                                   │ local methods answered here
                                                   └─ws://127.0.0.1:9119/api/ws─▶ Hermes gateway (proot guest)
```

proot does not isolate networking, so the guest's `127.0.0.1:9119` is the
phone's own loopback. REST calls keep going to port 9119 directly in this
slice.

## 1. Listener

- Binds `127.0.0.1` only, on `PREFERRED_PORT` 9120. If that port is taken it
  binds an OS-assigned port and reports the real one. Never `0.0.0.0`.
- One accept thread; two pump threads per connection. The server lives as
  long as the process; there is no stop API in this slice.
- Idempotent start: a second call returns the port already bound.
- The only timeouts are bounded ones for reading the client's request head
  (10 seconds) and for the upstream connect plus handshake (section 3).
- At most 64 connections at a time. Past the cap the upgrade is refused with
  `503` before any thread is started: any app on the phone can reach this
  port, and each connection holds a thread until it sends its request head.

## 2. Authenticating the phone

- Only `GET /api/ws` (any query string) is upgraded; anything else gets `404`.
- The session token is the trimmed content of
  `<HERMES_HOME>/.moch-gateway-token`, the same file Hermes uses. The gateway
  READS it per connection and never mints or writes it.
- The client presents it either as the `X-Hermes-Session-Token` request
  header or as the `token` query parameter. The app tries the header form
  first and the query form as a fallback, so both must work.
- Missing or wrong token gets HTTP `401` before the upgrade completes. A
  missing or unreadable token file gets `503`. Each body is one short
  plain-text line with `Connection: close`.
- Compare without branching on where the bytes differ. Never log, print or
  echo a token value, and never log client-supplied text (no path, no
  query): nothing on the phone may write into the app's log through this
  port.

## 3. Upstream connection

- For each authenticated client the gateway first opens ONE upstream
  WebSocket to `ws://127.0.0.1:9119/api/ws`, and only then completes the
  client's upgrade.
- Upstream query: the client's query with any `token` parameter removed and
  `token=<the session token>` appended. Hermes' WebSocket gate reads the
  credential only from the query, never from the session header, and the
  app's default dial sends the token as a header.
- Upstream request headers: `X-Hermes-Session-Token: <token>` set by the
  gateway, plus every client header whose name starts with `X-Hermes-`
  except the session token itself (today that is `X-Hermes-Push-Token`).
- Connect plus handshake timeout: 5 seconds. If the upstream cannot be
  reached or refuses, the client's upgrade is refused with HTTP
  `502 Bad Gateway`. The gateway never completes an upgrade it cannot
  serve: the app already handles a refused handshake (one retry in the
  legacy query form, then reconnect with backoff), whereas a socket that
  opens and then closes is reported as connected.

## 4. Proxying

- Client to upstream: each complete message is inspected. If it is a JSON-RPC
  request object (it has a string `method`) whose method is in the local set,
  the gateway answers it and does NOT forward it. Everything else — other
  requests, notifications, batch arrays, non-JSON text, binary frames — is
  forwarded unchanged.
- Upstream to client: every message is forwarded unchanged. That includes
  Hermes' server-to-client requests (approval, clarify, secret) and the
  client's responses to them; the gateway never interprets them.
- Ping and Pong are answered per the WebSocket RFC and flushed promptly.
- When either side closes, the other side is closed with the same close code
  and reason, and both pump threads exit. An established connection has no
  idle timeout.
- `TCP_NODELAY` on both sockets.

## 5. Local methods

Only these two JSON-RPC methods are answered by the gateway. The whole
`moch.gateway.*` namespace is reserved for it and is never proxied; an unknown
`moch.gateway.*` method answers `-32601 Method not found`.

- `moch.gateway.ping` answers `{ "ok": true }`.
- `moch.gateway.status` answers
  `{ "ok": true, "port": <moch port>, "hermesPort": <upstream port>, "hermesReady": <true when that port accepts a TCP connection> }`.
  The upstream port is `9119` in production and whatever the tests configure.

Both ignore their params. A notification (no `id`) in the local namespace is
dropped. A response is sent only when the request carries an `id`.

## Rust module API

`app/rust-runtime/src/moch_gateway.rs`:

```rust
pub const PREFERRED_PORT: u16 = 9120;
pub const WS_PATH: &str = "/api/ws";

/// Idempotent. Binds and spawns the accept thread. `hermes_home` is where
/// `.moch-gateway-token` is read from.
pub fn start(hermes_home: &Path) -> Result<u16, String>;
/// Port the production listener is bound to, if started.
pub fn port() -> Option<u16>;
/// Why the last `start` failed, if it did.
pub fn error() -> Option<String>;
```

The proxy itself is an instance type whose constructor takes the upstream
port, so the tests can run it on ephemeral ports against a fake Hermes
without the module-level static. Production passes `hermes_sup::HERMES_PORT`.

No new crates: existing dependencies only (`serde_json`, `tungstenite` 0.24
with the `handshake` feature, std). The code must build for
`aarch64-linux-android`.

## 6. Runtime info for the app

`hermes_sup::gateway_info_json()` (reached by the app as
`getEmbeddedGateway()`) gains three fields. The Kotlin bridge copies every key
through, so no Kotlin change is needed.

| field | type | meaning |
|---|---|---|
| `mochPort` | number or null | the gateway's port once started |
| `mochReady` | boolean | the port is bound and accepts a connection |
| `mochError` | string or null | why the gateway failed to start |

`port`, `ready`, `token` and `workspace` keep their current meaning: Hermes'
gateway.

## 7. App side

The app gains an optional dial target that is separate from the identity
host, so REST calls, the saved-server list and the backend fingerprint (which
all key on `host`) are untouched:

- `ConnConfig.wsHost?: string` — when set, the WebSocket dial goes to
  `wsHost` instead of `host`. It is set only for the embedded runtime, to
  `127.0.0.1:<mochPort>`, and is never persisted.
- `dialTransport.ts`: `DialTarget.wsHost?: string`; `buildDialUrl` and
  `redactedUrl` use `wsHost ?? host`.
- `mochWsHost(gw)` (pure, in `dialTransport.ts`) returns `'127.0.0.1:<port>'`
  only when `gw.mochReady === true` and `gw.mochPort` is an integer from 1 to
  65535; otherwise it returns `undefined`.
- `gateway.ts` `dial()`: on the embedded (private-host) path, the live
  `wsHost` replaces any earlier value on every dial, including removing a
  stale one, the same way the live token already replaces a stored one. It
  is read once when the dial starts and again from the probe that ends the
  readiness wait, so a dial that begins before the runtime reports anything
  still ends up on the gateway.
- `validateConfig` keeps `wsHost` only when it is a loopback host with a
  port from 1 to 65535, and stores it normalized.
- `mochiRuntime.ts` `EmbeddedGatewayInfo` gains optional `mochPort`,
  `mochReady` and `mochError`.

Fallback: with an older native runtime (no `mochReady`/`mochPort` in the
info) or a gateway that is not ready, no `wsHost` is set and the app dials
Hermes' port exactly as today.

## Tests

Rust (unit tests in `moch_gateway.rs`, each on its own ephemeral ports):

The fake upstream behaves like Hermes' gate: it refuses any handshake whose
query does not carry the expected token, and a session header does not count.

1. No token gets 401; a wrong token gets 401.
2. A token in the header is upgraded; a token in the query is upgraded.
3. A proxied request reaches the upstream byte-identical, and its response
   and an upstream event reach the client unchanged.
4. A local method is answered by the gateway and never reaches the upstream.
5. With nothing listening upstream, and with an upstream that refuses the
   handshake, the client's upgrade is refused with 502.
6. The upstream query always carries the gateway's token, whichever form the
   client dialed with.

TypeScript (`scripts/test-gateway-logic.ts`): `buildDialUrl` and
`redactedUrl` with and without `wsHost`; every branch of `mochWsHost`,
`withWsHost` and `sanitizeWsHost`.

TypeScript (`scripts/test-session-recovery.ts`, which drives the real
`dial()` against a local socket): the socket goes to `wsHost` while `host`
keeps Hermes' port and nothing persists `wsHost`; the target is taken from
the readiness probe; a stale target is dropped when the gateway is not
ready.

## Gates

From `app/`: `npm run typecheck`, `npm run lint` (0 errors),
`npm run test:gateway-logic` and the other offline script suites.
From `app/rust-runtime/`: `cargo test --locked`.

Pre-existing on the dev machine and not caused by this work: `test:imports`,
`test:relay` (the root `ws` package is not installed) and `test:slash` and
`test:live` (they need a live Hermes).
