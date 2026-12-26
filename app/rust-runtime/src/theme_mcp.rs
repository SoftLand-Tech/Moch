//! `moch-theme` — host-side MCP server for conversational UI theming.
//!
//! The React Native app owns the live draft theme session; this server is the
//! thinker-facing half. It exposes 13 tools over the same token-gated loopback
//! MCP wire as `moch-browser` (`mcp_server::serve`) and forwards each call to
//! the app through JNI (`state::jni_theme_rpc` → Kotlin `ThemeBridge` →
//! `mochThemeRpc` → `src/lib/themeAgent.ts`). The app answers synchronously
//! with `{"text": ..., "is_error": ...}`.
//!
//! Auth: the per-install token is the first URL path segment; the state file
//! (`<hermes home>/theme/mcp.json`) is written owner-only before any client
//! can connect. Loopback only. No token-bearing URL is returned in status
//! payloads handed back to the app layer.

use crate::mcp_server::{self, Dispatch, McpServer, ToolResult};
use crate::state::generate_token_hex;
use serde_json::{json, Value};
use std::fs;
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

const MCP_SERVER_NAME: &str = "moch-theme";
const MCP_SERVER_VERSION: &str = "1.0.0";
const PREFERRED_PORT: u16 = 9338;
const STATE_FILE: &str = "mcp.json";

pub const THEME_TOOL_NAMES: [&str; 22] = [
    "theme_get_state",
    "theme_create",
    "theme_edit",
    "theme_suggest",
    "theme_critique",
    "theme_preview",
    "theme_begin",
    "theme_patch",
    "theme_undo",
    "theme_redo",
    "theme_validate",
    "theme_commit",
    "theme_save",
    "theme_save_draft",
    "theme_publish",
    "theme_cancel",
    "theme_apply",
    "theme_duplicate",
    "theme_delete",
    "theme_resume",
    "theme_list",
    "theme_reset",
];

const BRIDGE_UNAVAILABLE_PREFIX: &str = "The Moch theme bridge is unavailable";

// ── Server state ───────────────────────────────────────────────────────────

#[derive(Clone)]
struct Live {
    url: String,
    port: u16,
}

static LIVE: OnceLock<Mutex<Option<Live>>> = OnceLock::new();

fn live_lock() -> &'static Mutex<Option<Live>> {
    LIVE.get_or_init(|| Mutex::new(None))
}

fn live_snapshot() -> Option<(String, u16)> {
    live_lock()
        .lock()
        .ok()?
        .as_ref()
        .map(|l| (l.url.clone(), l.port))
}

/// `http://127.0.0.1:<port>/<token>` once the server is up in this process.
pub fn endpoint() -> Option<String> {
    live_snapshot().map(|(url, _)| url)
}

fn state_path(home: &Path) -> PathBuf {
    home.join("theme").join(STATE_FILE)
}

fn load_or_mint_token(path: &Path) -> String {
    let existing = fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .and_then(|v| v.get("token").and_then(|t| t.as_str()).map(str::to_string))
        .filter(|t| t.len() >= 32 && t.bytes().all(|b| b.is_ascii_hexdigit()));
    existing.unwrap_or_else(|| generate_token_hex(24))
}

fn write_state(path: &Path, token: &str, port: u16, host_pid: u32) -> Result<(), String> {
    let body = json!({"token": token, "port": port, "pid": host_pid}).to_string();
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| format!("mkdir {}: {e}", dir.display()))?;
    }
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, body.as_bytes()).map_err(|e| format!("write {}: {e}", tmp.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    }
    fs::rename(&tmp, path).map_err(|e| format!("rename {}: {e}", path.display()))?;
    Ok(())
}

/// Start the server if it is not up; returns `{ok, url, port, started}`.
pub fn ensure_started() -> Value {
    if let Some((url, port)) = live_snapshot() {
        return json!({"ok": true, "url": url, "port": port, "started": false});
    }
    let cfg = match crate::state::get_config() {
        Ok(c) => c,
        Err(e) => return json!({"ok": false, "error": e}),
    };
    start_in(&cfg.hermes_home, cfg.host_pid)
}

/// `ensure_started` against an explicit home (tests and the dev binary).
pub fn start_in(home: &Path, host_pid: u32) -> Value {
    let mut guard = match live_lock().lock() {
        Ok(g) => g,
        Err(_) => return json!({"ok": false, "error": "server state lock poisoned"}),
    };
    if let Some(live) = guard.as_ref() {
        return json!({"ok": true, "url": live.url, "port": live.port, "started": false});
    }
    let path = state_path(home);
    let token = load_or_mint_token(&path);
    let listener = TcpListener::bind(("127.0.0.1", PREFERRED_PORT))
        .or_else(|_| TcpListener::bind(("127.0.0.1", 0)));
    let listener = match listener {
        Ok(l) => l,
        Err(e) => return json!({"ok": false, "error": format!("bind failed: {e}")}),
    };
    let port = listener.local_addr().map(|a| a.port()).unwrap_or(0);
    if let Err(e) = write_state(&path, &token, port, host_pid) {
        return json!({"ok": false, "error": e});
    }
    let url = format!("http://127.0.0.1:{port}/{token}");
    mcp_server::serve(listener, std::sync::Arc::new(make_server()), token);
    *guard = Some(Live { url: url.clone(), port });
    json!({"ok": true, "url": url, "port": port, "started": true})
}

/// Strip the token-bearing `url` from a status object handed back to the app,
/// keeping just the safe `port` (same contract as `moch-browser` status).
pub fn redact_status(mut status: Value) -> Value {
    let extracted = status
        .as_object_mut()
        .and_then(|obj| obj.remove("url"))
        .and_then(|v| match v {
            Value::String(s) => Some(s),
            _ => None,
        });
    if let Some(url) = extracted {
        if let Some(obj) = status.as_object_mut() {
            if let Some(port) = url
                .rsplit_once(':')
                .and_then(|(_, rest)| rest.split('/').next())
                .and_then(|p| p.parse::<u16>().ok())
            {
                obj.entry("port".to_string()).or_insert_with(|| json!(port));
            }
        }
    }
    status
}

// ── Thinker config seeding ─────────────────────────────────────────────────

/// OpenCode's `opencode.json`, with `mcp.moch-theme` pointing at `url`.
/// Preserves every existing key (including `mcp.moch-browser`) and refuses to
/// overwrite a file that is not valid JSON.
pub fn merge_mcp_config(existing_text: Option<&str>, url: &str) -> Result<String, String> {
    crate::mcp_hub::merge_opencode_server(existing_text, MCP_SERVER_NAME, url)
}

/// Write the OpenCode guest's config with this server's URL. Requires the
/// runtime config (the guest tree lives under it).
pub fn seed_opencode_config(url: &str) -> Value {
    let cfg = match crate::state::get_config() {
        Ok(c) => c,
        Err(e) => return json!({"ok": false, "error": e}),
    };
    let oc_dir = cfg.linux_dir.join("rootfs").join("root").join(".config").join("opencode");
    if let Err(e) = fs::create_dir_all(&oc_dir) {
        return json!({"ok": false, "error": format!("mkdir failed: {e}")});
    }
    let cfg_path = oc_dir.join("opencode.json");
    let existing = fs::read_to_string(&cfg_path).ok();
    let had_existing = existing.as_deref().map(|s| !s.trim().is_empty()).unwrap_or(false);
    let merged = match merge_mcp_config(existing.as_deref(), url) {
        Ok(m) => m,
        Err(e) => return json!({"ok": false, "error": e}),
    };
    if let Err(e) = fs::write(&cfg_path, merged) {
        return json!({"ok": false, "error": format!("config write failed: {e}")});
    }
    json!({"ok": true, "path": "/root/.config/opencode/opencode.json", "merged": had_existing})
}

// ── MCP server ─────────────────────────────────────────────────────────────

fn make_server() -> McpServer {
    let dispatch: Dispatch = std::sync::Arc::new(|name, args| {
        if !THEME_TOOL_NAMES.contains(&name) {
            return ToolResult::err(format!(
                "unknown tool: {name} — available tools: {}",
                THEME_TOOL_NAMES.join(", ")
            ));
        }
        let request = json!({
            "tool": name,
            "args": if args.is_object() { args.clone() } else { json!({}) },
        })
        .to_string();
        match crate::state::jni_theme_rpc(&request) {
            Ok(raw) => match serde_json::from_str::<Value>(&raw) {
                Ok(envelope) => {
                    let text = envelope.get("text").and_then(|v| v.as_str()).unwrap_or("");
                    let is_error = envelope
                        .get("is_error")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false);
                    if is_error {
                        ToolResult::err(text)
                    } else {
                        ToolResult::ok(text)
                    }
                }
                Err(_) => ToolResult::err(format!(
                    "The Moch theme bridge returned an invalid response: {}",
                    raw.chars().take(240).collect::<String>()
                )),
            },
            Err(e) => ToolResult::err(format!(
                "{BRIDGE_UNAVAILABLE_PREFIX} — the Moch app may not be open or its runtime is not ready ({e}). Ask the user to keep the Moch app open in the foreground and retry."
            )),
        }
    });
    McpServer {
        name: MCP_SERVER_NAME,
        version: MCP_SERVER_VERSION,
        tools: tool_defs(),
        dispatch,
    }
}

fn tool_defs() -> Vec<Value> {
    let object = |props: Value, required: &[&str]| {
        json!({
            "type": "object",
            "properties": props,
            "required": required,
            "additionalProperties": false
        })
    };
    let str_prop = |doc: &str| json!({"type": "string", "description": doc});
    let colors = json!({
        "type": "object",
        "description": "Palette token overrides, e.g. {\"accent\": \"#FF7A59\", \"bg\": \"#120C20\"}. Call theme_get_state for the full token list; unknown token names and invalid colors are rejected.",
        "additionalProperties": {"type": "string"}
    });
    let shapes = json!({
        "type": "object",
        "description": "Shape token overrides, e.g. {\"radiusCard\": 18, \"assistantCard\": true, \"askPlaceholder\": \"Ask…\"}. Numeric values are clamped to sane ranges; unknown tokens are rejected.",
        "additionalProperties": {"type": ["number", "boolean", "string"]}
    });
    let appearance = json!({
        "type": "string",
        "enum": ["dark", "light"],
        "description": "Theme appearance (drives status bar icons and light/dark base selection)"
    });
    let fonts = json!({
        "type": "object",
        "description": "Typography overrides: {\"body\": \"lora\", \"mono\": \"fira-code\", \"scale\": 1.08}. Bundled ids: inter, lora, space-grotesk, jetbrains-mono, fira-code. Custom refs: custom:fonts/<file>.ttf|.otf, with the file at /workspace/moch-theme/fonts/. scale clamps to 0.85..1.25.",
        "properties": {
            "body": {"type": "string", "description": "Bundled body font id or custom:fonts/<file>.ttf|.otf"},
            "mono": {"type": "string", "description": "Bundled mono font id or custom:fonts/<file>.ttf|.otf"},
            "scale": {"type": "number", "description": "Global type scale 0.85..1.25 (default 1)"}
        },
        "additionalProperties": false
    });
    let wallpaper = json!({
        "type": "object",
        "description": "Wallpaper overrides: {\"kind\":\"none\"} clears it. Preset: {\"kind\":\"preset\",\"preset\":\"aurora\",\"shade\":0.35,\"opacity\":1} — presets aurora, sunrise, forest, dusk, ocean, paper. Custom image: {\"kind\":\"image\",\"source\":\"custom:images/<file>.png|.jpg|.jpeg|.webp\",\"shade\":0.35,\"opacity\":1}; files live in /workspace/moch-theme/images/. shade 0..0.9, opacity 0..1.",
        "properties": {
            "kind": {"type": "string", "enum": ["none", "preset", "image"], "description": "Wallpaper kind"},
            "preset": {"type": "string", "enum": ["aurora", "sunrise", "forest", "dusk", "ocean", "paper"], "description": "Preset id when kind=preset"},
            "source": {"type": "string", "description": "custom:images/<filename>.png|.jpg|.jpeg|.webp when kind=image"},
            "shade": {"type": "number", "description": "Dark shade behind content, 0..0.9 (default 0.35)"},
            "opacity": {"type": "number", "description": "Wallpaper opacity, 0..1 (default 1)"}
        },
        "required": ["kind"],
        "additionalProperties": false
    });
    let icons = json!({
        "type": "object",
        "description": "Icon pack override: {\"pack\":\"lucide\"|\"ionicons\"|\"custom:icons/<folderName>\"}. Custom PNG icons live in /workspace/moch-theme/icons/<folderName>/; missing icons fall back to Lucide then Ionicons.",
        "properties": {
            "pack": {"type": "string", "description": "lucide, ionicons, or custom:icons/<folderName>"}
        },
        "additionalProperties": false
    });
    let tags = json!({
        "type": "array",
        "items": {"type": "string"},
        "description": "Short descriptive tags for the saved/published theme"
    });
    let meta_props = |include_name: bool| {
        let mut map = serde_json::Map::new();
        if include_name {
            map.insert(
                "name".into(),
                str_prop("Display name for the theme (required by theme_begin/save if changed)"),
            );
        }
        map.insert("description".into(), str_prop("One-sentence description of the theme"));
        map.insert("author".into(), str_prop("Author name or label"));
        map.insert("tags".into(), tags.clone());
        Value::Object(map)
    };

    let workflow_hint = "Workflow: call theme_get_state first; iterate with theme_patch (pass base_rev from the latest response); check contrast warnings; only save/publish/cancel when the user asks or confirms; one draft at a time. Builtins are edited in place as user overrides — use theme_reset(id) to restore a shipped builtin.";

    vec![
        json!({
            "name": "theme_get_state",
            "description": format!("Read the current theme state: active theme and open draft (if any) with resolved colors/shapes/fonts/wallpaper/icons, contrast report + warnings, assetWarnings, published/saved/draft theme lists with builtin/overridden flags, and the token vocabulary/limits/bundled fonts/wallpaper presets/workspace paths/workflow guide. Call this FIRST before editing. {workflow_hint}"),
            "inputSchema": object(json!({}), &[])
        }),
        json!({
            "name": "theme_begin",
            "description": format!("Create a new theme draft (safe default: never edits an existing theme). Optionally copy a base theme. Applies live immediately. Use theme_edit for an existing theme. {workflow_hint}"),
            "inputSchema": object(json!({
                "base": str_prop("Optional base theme id (see theme_list); defaults to the active theme"),
                "as_new": {"type": "boolean", "description": "Force a new copy draft instead of editing the existing theme in place; only when the user asks for a copy/remix/new theme"},
                "name": str_prop("Optional draft name (defaults to the existing theme name when editing in place, or '<base name> Remix' for a new copy)"),
                "description": str_prop("Optional description"),
                "author": str_prop("Optional author"),
                "appearance": appearance
            }), &[])
        }),
        json!({
            "name": "theme_patch",
            "description": format!("Apply a partial change to the open draft and preview it live. Pass colors and/or shapes and/or appearance and/or fonts and/or wallpaper and/or icons (plus optional name/description/author/tags). Pass base_rev from the latest response to detect conflicts; a stale base_rev is rejected without applying anything. Returns the changed token diff, contrast warnings, updated revision, and full resolved draft state. Derived tokens (accentSoft/onAccent/borders/status tints/terminal) recompute when their seed changes unless explicitly included. {workflow_hint}"),
            "inputSchema": object(json!({
                "base_rev": {"type": "integer", "description": "Revision from the latest state/patch response; stale values return a revision conflict"},
                "colors": colors,
                "shapes": shapes,
                "fonts": fonts.clone(),
                "wallpaper": wallpaper.clone(),
                "icons": icons.clone(),
                "appearance": appearance,
                "name": str_prop("Optional new draft name"),
                "description": str_prop("Optional description"),
                "author": str_prop("Optional author"),
                "tags": tags,
                "style": str_prop("Optional curated style preset to apply first (cozy, premium, minimal, playful, oled, focus, editorial, neon)"),
                "nudge": json!({
                    "type": "object",
                    "description": "Small perceptual adjustments, each an integer step from -5 to 5.",
                    "properties": {
                        "warmer": {"type": "integer", "minimum": -5, "maximum": 5},
                        "cooler": {"type": "integer", "minimum": -5, "maximum": 5},
                        "lighter": {"type": "integer", "minimum": -5, "maximum": 5},
                        "darker": {"type": "integer", "minimum": -5, "maximum": 5},
                        "softer": {"type": "integer", "minimum": -5, "maximum": 5},
                        "more_contrast": {"type": "integer", "minimum": -5, "maximum": 5},
                        "calmer": {"type": "integer", "minimum": -5, "maximum": 5},
                        "bigger_type": {"type": "integer", "minimum": -5, "maximum": 5}
                    },
                    "additionalProperties": false
                })
            }), &[])
        }),
        json!({
            "name": "theme_undo",
            "description": format!("Step back one snapshot in the open draft's undo history; the previous draft snapshot is applied live (including fonts/wallpaper/icons and colors/shapes). Errors if there is no draft or nothing to undo. {workflow_hint}"),
            "inputSchema": object(json!({}), &[])
        }),
        json!({
            "name": "theme_redo",
            "description": format!("Step forward one snapshot in the open draft's undo history; the redo snapshot is applied live. Errors if there is no draft or nothing to redo. {workflow_hint}"),
            "inputSchema": object(json!({}), &[])
        }),
        json!({
            "name": "theme_validate",
            "description": format!("Compute the full contrast report and warnings (for the open draft, or the active theme when no draft is open). Optionally pass colors/shapes/appearance/fonts/wallpaper/icons to validate a candidate patch WITHOUT applying it. Low contrast is reported in warnings, never as a tool error; invalid token names/values are errors. {workflow_hint}"),
            "inputSchema": object(json!({
                "colors": colors,
                "shapes": shapes,
                "fonts": fonts.clone(),
                "wallpaper": wallpaper.clone(),
                "icons": icons.clone(),
                "appearance": appearance
            }), &[])
        }),
        json!({
            "name": "theme_save",
            "description": format!("Save the open draft as a saved user theme (status 'saved'), make it the active persisted theme, keep it applied live, and close the draft. For an in-place draft it updates that same theme id instead of creating a new theme — published stays published, saved stays saved, draft becomes saved; editing a builtin stores a user override with the same builtin id/status (theme_reset restores the shipped builtin). Optional metadata overrides. Only call after the user asks or confirms. {workflow_hint}"),
            "inputSchema": object(meta_props(true), &[])
        }),
        json!({
            "name": "theme_save_draft",
            "description": format!("Save the open draft into the user library, restore the previously active theme live, and close the draft. For an in-place draft it updates the same theme id preserving its status (published stays published, saved stays saved, draft stays draft) instead of creating a new theme; editing a builtin stores a user override with the same id. A new draft is stored with status 'draft' (editable later via theme_resume). Optional name override. Only call after the user asks or confirms. {workflow_hint}"),
            "inputSchema": object(json!({
                "name": str_prop("Optional name override")
            }), &[])
        }),
        json!({
            "name": "theme_publish",
            "description": format!("Publish the open draft locally into the published theme gallery (status 'published', visible in theme_list and the Themes UI), make it active, close the draft, and return a shareable export definition. For an in-place draft it updates the same theme id instead of creating a duplicate published entry; editing a builtin publishes the user override under the same id. No network call is performed. Only call when the user asks or confirms. {workflow_hint}"),
            "inputSchema": object(meta_props(true), &[])
        }),
        json!({
            "name": "theme_cancel",
            "description": format!("Discard the open draft, clear its backup, and restore the previously active theme live. Only call when the user asks or confirms. {workflow_hint}"),
            "inputSchema": object(json!({}), &[])
        }),
        json!({
            "name": "theme_resume",
            "description": format!("Edit an existing theme in place (user theme or builtin; a builtin edit is stored as a user override with the same id). Pass as_new/as_copy=true to start a copy instead. If another draft is open, it is stashed as a draft copy by default. {workflow_hint}"),
            "inputSchema": object(json!({
                "id": str_prop("Theme id from theme_list (published, saved, or drafts)"),
                "as_new": {"type": "boolean", "description": "Force a new copy draft instead of editing the existing theme in place; only when the user asks for a copy/remix/new theme"}
            }), &["id"])
        }),
        json!({
            "name": "theme_list",
            "description": format!("List available themes as compact summaries grouped into published (builtins with overrides applied + published user themes), saved user themes, and drafts. Each summary includes id, name, appearance, builtin, overridden, and hasWallpaper. Use ids with theme_begin(base=...) or theme_resume(id=...). {workflow_hint}"),
            "inputSchema": object(json!({}), &[])
        }),
        json!({
            "name": "theme_create",
            "description": format!("Create a new theme draft and apply it live. Never edits or renames an existing theme. Optionally copy a base theme and set metadata. If a draft is open, stash it as a draft copy by default (if_open=error|discard also available). {workflow_hint}"),
            "inputSchema": object(json!({
                "name": str_prop("Display name for the new theme"),
                "base": str_prop("Optional base theme id/name to copy"),
                "description": str_prop("Optional description"),
                "author": str_prop("Optional author"),
                "appearance": appearance,
                "if_open": {"type": "string", "enum": ["stash", "error", "discard"], "description": "What to do with an already-open draft (default stash)"},
                "style": str_prop("Optional curated style preset: cozy, premium, minimal, playful, oled, focus, editorial, neon")
            }), &[])
        }),
        json!({
            "name": "theme_edit",
            "description": format!("Edit an existing theme in place (user theme or builtin; a builtin edit is stored as a user override with the same id). Pass as_copy=true to start a copy. If another draft is open, stash it as a draft copy by default. {workflow_hint}"),
            "inputSchema": object(json!({
                "id": str_prop("Theme id or unique name from theme_list"),
                "as_copy": {"type": "boolean", "description": "Start a copy draft instead of editing in place"},
                "if_open": {"type": "string", "enum": ["stash", "error", "discard"], "description": "What to do with an already-open draft (default stash)"}
            }), &["id"])
        }),
        json!({
            "name": "theme_suggest",
            "description": format!("Suggest 1-5 curated style presets matching a mood/prompt. Returns ids, names, descriptions, appearance, why, and seed swatches; does NOT apply anything. Use with theme_create(style=...) or theme_patch(style=...). {workflow_hint}"),
            "inputSchema": object(json!({
                "prompt": str_prop("Free-text mood or request, e.g. cozy, premium, minimal, playful"),
                "appearance": appearance,
                "count": {"type": "integer", "minimum": 1, "maximum": 5, "description": "Number of suggestions (default 3)"}
            }), &[])
        }),
        json!({
            "name": "theme_critique",
            "description": format!("Score the open draft (or active theme) against contrast and design checks. Returns score, issues with fixes, contrast pairs, warnings, and a summary. Does NOT change anything. {workflow_hint}"),
            "inputSchema": object(json!({}), &[])
        }),
        json!({
            "name": "theme_preview",
            "description": format!("Return a structured preview of the open draft (or active theme): swatches, mock surfaces (assistant/user bubbles, card, composer, accent), fonts, wallpaper, icons, and contrast. Does NOT change anything. {workflow_hint}"),
            "inputSchema": object(json!({}), &[])
        }),
        json!({
            "name": "theme_commit",
            "description": format!("Commit the open draft: as=active (saved + active, default), draft (fork to a draft copy for in-place edits), or published (same id/status, no duplicate). Optional metadata. {workflow_hint}"),
            "inputSchema": object(json!({
                "as": {"type": "string", "enum": ["active", "saved", "draft", "published"], "description": "Commit target (default active)"},
                "name": str_prop("Optional name override"),
                "description": str_prop("Optional description"),
                "author": str_prop("Optional author"),
                "tags": tags,
                "activate": {"type": "boolean", "description": "For in-place edits of a non-active theme, also make it active"}
            }), &[])
        }),
        json!({
            "name": "theme_apply",
            "description": format!("Switch the active theme without editing it or creating an override. If a draft is open, stash it as a draft copy by default. {workflow_hint}"),
            "inputSchema": object(json!({
                "id": str_prop("Theme id or unique name from theme_list"),
                "if_open": {"type": "string", "enum": ["stash", "error", "discard"], "description": "What to do with an already-open draft (default stash)"}
            }), &["id"])
        }),
        json!({
            "name": "theme_duplicate",
            "description": format!("Copy a theme to a new saved theme (not active, no draft). {workflow_hint}"),
            "inputSchema": object(json!({
                "id": str_prop("Theme id or unique name from theme_list"),
                "name": str_prop("Optional name for the copy")
            }), &["id"])
        }),
        json!({
            "name": "theme_delete",
            "description": format!("Delete a user theme (builtin override => restore the shipped builtin). Closes an open draft targeting it first; active fallback is Mocheme. {workflow_hint}"),
            "inputSchema": object(json!({
                "id": str_prop("Theme id or unique name from theme_list")
            }), &["id"])
        }),
        json!({
            "name": "theme_reset",
            "description": format!("Remove a user override for a builtin theme and restore the shipped builtin definition (palette, shapes, fonts, wallpaper, icons). If the builtin is active it is re-applied live. Use this to undo in-place edits to a builtin; for user-created themes use the Themes UI delete action instead. {workflow_hint}"),
            "inputSchema": object(json!({
                "id": str_prop("Builtin theme id whose user override should be removed (e.g. daylight)")
            }), &["id"])
        }),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpStream;

    #[test]
    fn tool_table_has_all_twenty_two_tools() {
        let tools = tool_defs();
        let names: Vec<String> = tools
            .iter()
            .map(|t| t["name"].as_str().unwrap_or("").to_string())
            .collect();
        assert_eq!(names.len(), 22, "{names:?}");
        for expected in THEME_TOOL_NAMES {
            assert!(names.iter().any(|n| n == expected), "missing {expected} in {names:?}");
        }
        for t in tools {
            let schema = &t["inputSchema"];
            assert_eq!(schema["type"], "object", "{}", t["name"]);
            for key in t
                .get("inputSchema")
                .and_then(|s| s.get("required"))
                .and_then(|r| r.as_array())
                .map(|a| a.as_slice())
                .unwrap_or(&[])
            {
                assert!(
                    schema["properties"].get(key.as_str().unwrap()).is_some(),
                    "{} requires unknown {}",
                    t["name"],
                    key
                );
            }
            let desc = t["description"].as_str().unwrap_or("");
            assert!(desc.len() > 40, "{} needs a rich description", t["name"]);
        }
    }

    #[test]
    fn token_is_stable_per_install_and_private_on_disk() {
        let dir = std::env::temp_dir().join(format!("moch-theme-mcp-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let path = state_path(&dir);
        let first = load_or_mint_token(&path);
        assert_eq!(first.len(), 48, "generate_token_hex(24) produces 48 hex chars");
        write_state(&path, &first, 9338, 4242).unwrap();
        assert_eq!(load_or_mint_token(&path), first, "a written token is reused");
        let raw: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!((raw["port"].as_u64(), raw["pid"].as_u64()), (Some(9338), Some(4242)));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        }
        fs::write(&path, "{\"token\":\"short\"}").unwrap();
        assert_ne!(load_or_mint_token(&path), "short");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn opencode_config_merge_preserves_browser_and_users_settings() {
        let existing = r#"{"theme":"dark","mcp":{"servers":{"moch-browser":{"type":"remote","url":"http://127.0.0.1:9336/abc","enabled":true}}}}"#;
        let out = merge_mcp_config(Some(existing), "http://127.0.0.1:9338/def").unwrap();
        let val: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(val["theme"], "dark");
        assert_eq!(val["mcp"]["servers"]["moch-browser"]["url"], "http://127.0.0.1:9336/abc");
        assert_eq!(val["mcp"]["servers"]["moch-theme"]["url"], "http://127.0.0.1:9338/def");
        assert_eq!(val["mcp"]["servers"]["moch-theme"]["type"], "remote");
        assert_eq!(val["mcp"]["servers"]["moch-theme"]["enabled"], true);
        // A second theme seed only replaces the theme entry.
        let again = merge_mcp_config(Some(&out), "http://127.0.0.1:9339/ghi").unwrap();
        let val: Value = serde_json::from_str(&again).unwrap();
        assert_eq!(val["mcp"]["servers"]["moch-theme"]["url"], "http://127.0.0.1:9339/ghi");
        assert_eq!(val["mcp"]["servers"]["moch-browser"]["url"], "http://127.0.0.1:9336/abc");
        // A browser seed after a theme seed keeps the theme entry too.
        let after_browser = crate::browser_mcp::merge_mcp_config(Some(&again), "http://127.0.0.1:9336/zzz").unwrap();
        let val: Value = serde_json::from_str(&after_browser).unwrap();
        assert_eq!(val["mcp"]["servers"]["moch-browser"]["url"], "http://127.0.0.1:9336/zzz");
        assert_eq!(val["mcp"]["servers"]["moch-theme"]["url"], "http://127.0.0.1:9339/ghi");
        assert!(merge_mcp_config(Some("{broken"), "http://127.0.0.1:9338/abc").is_err());
    }

    #[test]
    fn redacted_status_drops_token_url_but_keeps_port() {
        let out = redact_status(json!({"ok": true, "url": "http://127.0.0.1:9338/secret-token", "started": true}));
        assert_eq!(out["port"], 9338);
        assert!(out.get("url").is_none());
        assert_eq!(out["ok"], true);
    }

    #[test]
    fn dispatch_without_jni_returns_error_not_panic() {
        let server = make_server();
        let unknown = (server.dispatch)("not_a_tool", &json!({}));
        assert!(unknown.is_error);
        assert!(unknown.text.contains("available tools"), "{}", unknown.text);
        let result = (server.dispatch)("theme_get_state", &json!({}));
        assert!(result.is_error, "{}", result.text);
        assert!(result.text.starts_with(BRIDGE_UNAVAILABLE_PREFIX), "{}", result.text);
    }

    #[test]
    fn server_serves_full_tool_table_and_locks_the_door() {
        let dir = std::env::temp_dir().join(format!("moch-theme-mcp-live-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let started = start_in(&dir, 4242);
        assert_eq!(started["ok"], true, "{started}");
        let url = started["url"].as_str().unwrap().to_string();
        let port = started["port"].as_u64().unwrap() as u16;
        assert!(port > 0);
        assert!(endpoint().is_some());
        let (root, token) = url.rsplit_once('/').unwrap();

        let http = |path: &str, body: &str| -> (u16, String) {
            let addr: std::net::SocketAddr =
                format!("127.0.0.1:{}", root.rsplit_once(':').unwrap().1).parse().unwrap();
            let mut stream = TcpStream::connect(addr).unwrap();
            let req = format!(
                "POST {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            );
            stream.write_all(req.as_bytes()).unwrap();
            let mut raw = String::new();
            stream.read_to_string(&mut raw).unwrap();
            let status = raw.split_whitespace().nth(1).and_then(|s| s.parse().ok()).unwrap_or(0);
            (status, raw.split_once("\r\n\r\n").map(|(_, b)| b.to_string()).unwrap_or_default())
        };

        let (status, body) = http(
            &format!("/{token}/mcp"),
            r#"{"jsonrpc":"2.0","id":1,"method":"tools/list"}"#,
        );
        assert_eq!(status, 200);
        for name in THEME_TOOL_NAMES {
            assert!(body.contains(name), "tools/list missing {name}: {body}");
        }
        let (status, body) = http(
            &format!("/{token}/mcp"),
            r#"{"jsonrpc":"2.0","id":1,"method":"initialize"}"#,
        );
        assert_eq!(
            (status, body.contains("\"moch-theme\""), body.contains("\"1.0.0\"")),
            (200, true, true),
            "{body}"
        );
        let (status, body) = http(
            &format!("/{token}/mcp"),
            r#"{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"theme_get_state"}}"#,
        );
        assert_eq!(status, 200);
        assert!(
            body.contains("\"isError\":true") && body.contains(BRIDGE_UNAVAILABLE_PREFIX),
            "{body}"
        );
        assert_eq!(
            http("/mcp", r#"{"jsonrpc":"2.0","id":1,"method":"tools/list"}"#).0,
            403,
            "no token, no tools"
        );
        let _ = fs::remove_dir_all(&dir);
    }
}
