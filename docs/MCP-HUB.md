# Shared MCP hub (custom servers across thinkers)

Custom MCP servers added from **Connectors → + Add** are typed once and
projected into every registered thinker instead of living only in Hermes'
`config.yaml`.

## Topology

```
Connectors screen
  └─ mcp.servers.add / set_api_key / remove   (Hermes RPC, unchanged contract)
       └─ moch.rpc_mcp_hub (wraps the handler after Hermes succeeds)
            └─ moch.mcp_hub
                 ├─ <HERMES_HOME>/mcp-hub.json   canonical registry (0600)
                 └─ adapters (registered by id)
                      ├─ hermes   → config.yaml mcp_servers + .env secrets
                      ├─ opencode → guest rootfs/root/.config/opencode/opencode.json
                      └─ <future> ← just call mcp_hub.register_adapter(...)
```

`mcp-hub.json` is harness-neutral:

```json
{
  "schema": 1,
  "servers": {
    "context7": {
      "config": {
        "url": "https://mcp.context7.com/mcp",
        "headers": {"Authorization": "Bearer ${MCP_CONTEXT7_API_KEY}"}
      },
      "secrets": {"MCP_CONTEXT7_API_KEY": "sk-…"},
      "updated_at": "2026-12-19T00:00:00+00:00"
    }
  }
}
```

`config` is the Hermes-style server block (`url` / `command` / `args` / `env` /
`headers` / `auth` / `tools` / `enabled`). `secrets` maps each referenced
`${VAR}` name to its value, so another harness can materialize it without
knowing where Hermes keeps `.env`.

## Per-harness projection

- **Hermes** (`HermesAdapter`): writes `mcp_servers.<name>` via
  `hermes_cli.mcp_config` and saves referenced secrets to `.env`. On the
  mutation RPC path Hermes has already been written by its own handler, so the
  hub skips this adapter there.
- **OpenCode** (`OpenCodeAdapter`): writes the v2 config shape
  `mcp.servers.<name>` (`type: remote` with `url` / `headers` / `oauth: false`,
  or `type: local` with command array / `environment`; disabled maps to
  `"disabled": true`). Existing `opencode.json` keys and user-managed servers
  are preserved; legacy flat `mcp.<name>` entries are migrated into
  `mcp.servers`; invalid JSON is refused rather than overwritten. Unresolved
  `${VAR}` refs become OpenCode's `{env:VAR}` form. OAuth servers signed in via
  Hermes export their current access token (`HERMES_HOME/mcp-tokens/<name>.json`)
  as an `Authorization: Bearer` header with `"oauth": false`, so OpenCode does
  not require a second sign-in.
- **Native OpenCode ensure** (Rust `mcp_hub.rs`): the OpenCode launcher reads the
  same `mcp-hub.json` on every `moch.opencode.ensure` / native ensure and merges
  the registry plus `moch-browser` into `opencode.json`. This restores custom
  servers after a guest rebuild or fresh OpenCode install even if Hermes never
  started in that app run.

## Catalog & sign-in

`app/hermes-src/optional-mcps/` ships the bundled curated catalog (68 hosted
HTTP entries: 56 OAuth, 10 no-auth, 2 API-token). `hermes_boot._seed_bundled_mcps`
copies them into `<HERMES_HOME>/optional-mcps` at boot without overwriting
hand-dropped entries.

In the Connectors screen:
- **No auth** entries install and are usable immediately.
- **API-token** (`type: api_key`) entries install first and open the API-key
  sheet (`mcp.servers.set_api_key`), which fans the token into the shared
  registry + every harness.
- **OAuth** entries open the sheet and start sign-in by default in the app's
  built-in Browser tab (`openInAppBrowserTab(url, {match, onMatch})`). The
  gateway's loopback `/callback` completes PKCE/token exchange; the one-shot
  `TabWatch` in the Browser screen closes the login tab and returns to
  Connectors, where polling marks the server signed in. An “Open in my browser
  instead” fallback remains for providers that refuse embedded WebViews.

## Adding a future thinker

Implement `moch.mcp_hub.HarnessAdapter` (`id`, `available()`, `upsert(name,
record)`, `remove(name)`, optional `sync(servers)`) and call
`mcp_hub.register_adapter(MyAdapter())` at boot. Existing registry entries are
synced on registration, and every subsequent add / API-key save / remove fans
out automatically. Adapter failures are isolated and reported via
`moch.mcpHub.sync` / logged as warnings; they never fail the user's RPC.

## Sync triggers

- `mcp.servers.add`, `mcp.servers.set_api_key`, `mcp.servers.remove` (wrapped).
- OAuth `start` / approved `poll` / successful `test` (wrapped; exports token).
- `hermes_cli.mcp_catalog.install_entry` (runtime-patched) records synchronous
  catalog installs too.
- Gateway boot imports existing Hermes `mcp_servers` into the registry, then
  re-projects to non-Hermes harnesses.
- Every native OpenCode ensure re-projects the registry.
- In OpenCode mode, connector changes reload the guest OpenCode server so it
  re-reads `opencode.json`.
- Diagnostics: `moch.mcpHub.status` and `moch.mcpHub.sync` RPCs.
