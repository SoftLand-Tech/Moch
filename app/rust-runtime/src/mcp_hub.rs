//! Shared MCP registry → OpenCode config projection.
//!
//! The Python gateway's `moch.mcp_hub` owns `<HERMES_HOME>/mcp-hub.json`:
//! one harness-neutral record per user-added MCP server. OpenCode's launcher
//! runs in the native Rust runtime (which does not run the Python gateway
//! when OpenCode is the active thinker), so the same registry is read here
//! and merged into the guest's `opencode.json` on every ensure. That keeps
//! custom servers available after a guest rebuild / fresh OpenCode install,
//! even when the Hermes side never started in this app run.
//!
//! OpenCode v2 config shape: `mcp.servers.<name>` (`type: local | remote`).
//! Older flat `mcp.<name>` entries are migrated in place and every unrelated
//! key the user wrote is preserved. A file that is not valid JSON is refused,
//! never replaced.

use serde_json::{json, Map, Value};
use std::fs;
use std::path::{Path, PathBuf};

pub const REGISTRY_FILENAME: &str = "mcp-hub.json";

pub fn registry_path(hermes_home: &Path) -> PathBuf {
    hermes_home.join(REGISTRY_FILENAME)
}

/// Read `servers` from the shared registry. Missing/corrupt files are treated
/// as an empty registry (the browser-only sync must still work).
pub fn read_registry_servers(hermes_home: &Path) -> Map<String, Value> {
    let Ok(text) = fs::read_to_string(registry_path(hermes_home)) else {
        return Map::new();
    };
    let Ok(value) = serde_json::from_str::<Value>(&text) else {
        return Map::new();
    };
    value
        .get("servers")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default()
}

/// Register (or refresh) a host-managed MCP server in the shared registry.
///
/// A host record carries `"host": true`; Rust's OpenCode projection already
/// ignores that flag (it reads `config`), while the Python hub only projects
/// host records into Hermes. That lets both thinkers discover built-in
/// `moch-*` servers without ever overwriting a user-owned connector.
pub fn upsert_host_server(hermes_home: &Path, name: &str, url: &str) -> Value {
    let path = registry_path(hermes_home);
    let mut doc: Map<String, Value> = match fs::read_to_string(&path) {
        Ok(text) if !text.trim().is_empty() => match serde_json::from_str::<Value>(&text) {
            Ok(Value::Object(obj)) => obj,
            Ok(_) => return json!({"ok": false, "error": "mcp-hub.json is not a JSON object — refusing to overwrite"}),
            Err(_) => return json!({"ok": false, "error": "mcp-hub.json is not valid JSON — refusing to overwrite"}),
        },
        Ok(_) => Map::new(),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Map::new(),
        Err(e) => return json!({"ok": false, "error": format!("read {}: {e}", path.display())}),
    };
    let mut servers = match doc.remove("servers") {
        Some(Value::Object(map)) => map,
        Some(Value::Null) | None => Map::new(),
        Some(_) => return json!({"ok": false, "error": "mcp-hub.json 'servers' is not an object — refusing to overwrite"}),
    };
    servers.insert(
        name.to_string(),
        json!({
            "config": {"url": url, "enabled": true},
            "secrets": {},
            "host": true
        }),
    );
    doc.insert("servers".to_string(), Value::Object(servers));
    doc.entry("schema".to_string()).or_insert(json!(1));
    if let Some(dir) = path.parent() {
        if let Err(e) = fs::create_dir_all(dir) {
            return json!({"ok": false, "error": format!("mkdir {}: {e}", dir.display())});
        }
    }
    let body = match serde_json::to_string_pretty(&Value::Object(doc)) {
        Ok(s) => s + "\n",
        Err(e) => return json!({"ok": false, "error": format!("serialize registry: {e}")}),
    };
    let tmp = path.with_extension("json.tmp");
    if let Err(e) = fs::write(&tmp, body.as_bytes()) {
        return json!({"ok": false, "error": format!("write {}: {e}", tmp.display())});
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    }
    if let Err(e) = fs::rename(&tmp, &path) {
        return json!({"ok": false, "error": format!("rename {}: {e}", path.display())});
    }
    json!({"ok": true, "path": path.to_string_lossy()})
}

fn default_env_key(name: &str) -> String {
    let mapped: String = name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' {
                c.to_ascii_uppercase()
            } else {
                '_'
            }
        })
        .collect();
    format!("MCP_{}_API_KEY", mapped.trim_matches('_'))
}

fn default_oauth_token_key(name: &str) -> String {
    let base = default_env_key(name);
    match base.strip_suffix("_API_KEY") {
        Some(stem) => format!("{stem}_OAUTH_TOKEN"),
        None => format!("{base}_OAUTH_TOKEN"),
    }
}

fn secret_ref_names(value: &str) -> Vec<String> {
    let mut names = Vec::new();
    let mut rest = value;
    while let Some(start) = rest.find("${") {
        let after = &rest[start + 2..];
        let Some(end) = after.find('}') else {
            break;
        };
        names.push(after[..end].to_string());
        rest = &after[end + 1..];
    }
    names
}

/// Expand `${VAR}` against the registry secrets, then the process env.
/// Unresolved refs become OpenCode's `{env:VAR}` placeholder.
fn resolve_secret_refs(value: &str, secrets: &Map<String, Value>) -> String {
    let mut out = String::with_capacity(value.len());
    let mut rest = value;
    while let Some(start) = rest.find("${") {
        out.push_str(&rest[..start]);
        let after = &rest[start + 2..];
        if let Some(end) = after.find('}') {
            let key = &after[..end];
            let from_secrets = secrets
                .get(key)
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let resolved = from_secrets.or_else(|| {
                std::env::var(key).ok().filter(|s| !s.is_empty())
            });
            match resolved {
                Some(v) => out.push_str(&v),
                None => {
                    out.push_str("{env:");
                    out.push_str(key);
                    out.push('}');
                }
            }
            rest = &after[end + 1..];
        } else {
            out.push_str("${");
            rest = after;
        }
    }
    out.push_str(rest);
    out
}

/// Translate one registry record into an OpenCode v2 `mcp.servers` entry.
pub fn opencode_entry(name: &str, record: &Value) -> Option<Value> {
    let obj = record.as_object()?;
    let cfg = obj.get("config").and_then(Value::as_object)?;
    let secrets = obj
        .get("secrets")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let enabled = cfg.get("enabled") != Some(&Value::Bool(false));

    if let Some(url) = cfg.get("url").and_then(Value::as_str).filter(|s| !s.trim().is_empty()) {
        let mut entry = Map::new();
        entry.insert("type".into(), json!("remote"));
        entry.insert("url".into(), json!(url.trim()));

        let mut headers = Map::new();
        if let Some(raw) = cfg.get("headers").and_then(Value::as_object) {
            for (key, value) in raw {
                if let Some(text) = value.as_str() {
                    headers.insert(key.clone(), json!(resolve_secret_refs(text, &secrets)));
                }
            }
        }
        if headers.is_empty() {
            let key = default_env_key(name);
            if let Some(secret) = secrets.get(&key).and_then(Value::as_str).filter(|s| !s.is_empty()) {
                headers.insert("Authorization".into(), json!(format!("Bearer {secret}")));
            }
        }
        if cfg.get("auth").and_then(Value::as_str) == Some("oauth") {
            let key = default_oauth_token_key(name);
            if let Some(token) = secrets.get(&key).and_then(Value::as_str).filter(|s| !s.is_empty()) {
                headers
                    .entry("Authorization".to_string())
                    .or_insert_with(|| json!(format!("Bearer {token}")));
            }
        }
        if !headers.is_empty() {
            let has_bearer = headers.keys().any(|k| k.eq_ignore_ascii_case("authorization"));
            entry.insert("headers".into(), Value::Object(headers));
            if cfg.get("auth").and_then(Value::as_str) != Some("oauth") || has_bearer {
                entry.insert("oauth".into(), json!(false));
            }
        }
        if !enabled {
            entry.insert("disabled".into(), json!(true));
        }
        return Some(Value::Object(entry));
    }

    if let Some(command) = cfg
        .get("command")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let mut argv = vec![json!(command)];
        if let Some(args) = cfg.get("args").and_then(Value::as_array) {
            for arg in args {
                argv.push(match arg {
                    Value::String(s) => json!(s),
                    other => json!(other.to_string()),
                });
            }
        }
        let mut entry = Map::new();
        entry.insert("type".into(), json!("local"));
        entry.insert("command".into(), Value::Array(argv));

        let mut environment = Map::new();
        let mut referenced: std::collections::HashSet<String> = std::collections::HashSet::new();
        if let Some(raw) = cfg.get("env").and_then(Value::as_object) {
            for (key, value) in raw {
                if let Some(text) = value.as_str() {
                    referenced.extend(secret_ref_names(text));
                    environment.insert(key.clone(), json!(resolve_secret_refs(text, &secrets)));
                }
            }
        }
        for (key, value) in &secrets {
            if let Some(text) = value.as_str().filter(|s| !s.is_empty()) {
                if !referenced.contains(key) {
                    environment
                        .entry(key.clone())
                        .or_insert_with(|| json!(text));
                }
            }
        }
        if !environment.is_empty() {
            entry.insert("environment".into(), Value::Object(environment));
        }
        if !enabled {
            entry.insert("disabled".into(), json!(true));
        }
        return Some(Value::Object(entry));
    }

    None
}

/// Merge the browser server + registry servers into an `opencode.json` text.
///
/// `existing_text` keeps every unrelated key (theme, providers, other MCP
/// entries, mcp.timeout, ...). `browser_url=None` leaves the browser entry
/// untouched unless a legacy flat entry is migrated.
pub fn merge_opencode_config(
    existing_text: Option<&str>,
    browser_url: Option<&str>,
    registry: &Map<String, Value>,
) -> Result<String, String> {
    let mut doc: Map<String, Value> = Map::new();
    if let Some(txt) = existing_text {
        if !txt.trim().is_empty() {
            let parsed: Value = serde_json::from_str(txt)
                .map_err(|_| "existing opencode.json is not valid JSON — refusing to overwrite".to_string())?;
            match parsed {
                Value::Object(obj) => doc = obj,
                _ => {
                    return Err(
                        "existing opencode.json is not a JSON object — refusing to overwrite".to_string(),
                    )
                }
            }
        }
    }

    let mut mcp: Map<String, Value> = match doc.remove("mcp") {
        Some(Value::Object(obj)) => obj,
        Some(Value::Null) | None => Map::new(),
        Some(_) => {
            return Err("existing opencode.json 'mcp' is not an object — refusing to overwrite".to_string())
        }
    };
    let mut servers: Map<String, Value> = match mcp.remove("servers") {
        Some(Value::Object(obj)) => obj,
        Some(Value::Null) | None => Map::new(),
        Some(_) => {
            return Err(
                "existing opencode.json 'mcp.servers' is not an object — refusing to overwrite".to_string(),
            )
        }
    };

    // Migrate pre-v2 flat mcp.<name> entries to mcp.servers.<name>, keeping
    // the user's own entries and leaving `timeout` in place.
    let legacy_keys: Vec<String> = mcp
        .iter()
        .filter(|(key, value)| {
            if key.as_str() == "timeout" {
                return false;
            }
            value
                .as_object()
                .and_then(|o| o.get("type"))
                .and_then(Value::as_str)
                .map(|t| t == "local" || t == "remote")
                .unwrap_or(false)
        })
        .map(|(key, _)| key.clone())
        .collect();
    for key in legacy_keys {
        if let Some(value) = mcp.remove(&key) {
            servers.entry(key).or_insert(value);
        }
    }

    for (name, record) in registry {
        if let Some(entry) = opencode_entry(name, record) {
            servers.insert(name.clone(), entry);
        }
    }
    if let Some(url) = browser_url.filter(|u| !u.trim().is_empty()) {
        servers.insert(
            "moch-browser".to_string(),
            json!({"type": "remote", "url": url, "oauth": false}),
        );
    }

    mcp.insert("servers".into(), Value::Object(servers));
    doc.insert("mcp".into(), Value::Object(mcp));
    serde_json::to_string_pretty(&Value::Object(doc))
        .map(|s| s + "\n")
        .map_err(|e| e.to_string())
}

/// Merge one host-managed remote server (for example `moch-theme`) into an
/// existing `opencode.json`, preserving every unrelated key and server entry.
///
/// `merge_opencode_config` handles the browser + shared registry projection;
/// this is the small companion used by a second host server so it can be added
/// without knowing about the registry or replacing the browser entry.
pub fn merge_opencode_server(
    existing_text: Option<&str>,
    server_name: &str,
    url: &str,
) -> Result<String, String> {
    let mut doc: Map<String, Value> = Map::new();
    if let Some(txt) = existing_text {
        if !txt.trim().is_empty() {
            let parsed: Value = serde_json::from_str(txt)
                .map_err(|_| "existing opencode.json is not valid JSON — refusing to overwrite".to_string())?;
            match parsed {
                Value::Object(obj) => doc = obj,
                _ => {
                    return Err(
                        "existing opencode.json is not a JSON object — refusing to overwrite".to_string(),
                    )
                }
            }
        }
    }

    let mut mcp: Map<String, Value> = match doc.remove("mcp") {
        Some(Value::Object(obj)) => obj,
        Some(Value::Null) | None => Map::new(),
        Some(_) => {
            return Err("existing opencode.json 'mcp' is not an object — refusing to overwrite".to_string())
        }
    };
    let mut servers: Map<String, Value> = match mcp.remove("servers") {
        Some(Value::Object(obj)) => obj,
        Some(Value::Null) | None => Map::new(),
        Some(_) => {
            return Err(
                "existing opencode.json 'mcp.servers' is not an object — refusing to overwrite".to_string(),
            )
        }
    };

    servers.insert(
        server_name.to_string(),
        json!({"type": "remote", "url": url, "enabled": true}),
    );

    mcp.insert("servers".into(), Value::Object(servers));
    doc.insert("mcp".into(), Value::Object(mcp));
    serde_json::to_string_pretty(&Value::Object(doc))
        .map(|s| s + "\n")
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn registry_with(name: &str, record: Value) -> Map<String, Value> {
        let mut map = Map::new();
        map.insert(name.to_string(), record);
        map
    }

    #[test]
    fn registry_read_handles_missing_and_corrupt_files() {
        let dir = std::env::temp_dir().join(format!("moch-mcp-hub-read-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        assert!(read_registry_servers(&dir).is_empty());
        fs::write(registry_path(&dir), "{broken").unwrap();
        assert!(read_registry_servers(&dir).is_empty());
        fs::write(
            registry_path(&dir),
            r#"{"schema":1,"servers":{"ctx":{"config":{"url":"https://x/mcp"},"secrets":{}}}}"#,
        )
        .unwrap();
        let servers = read_registry_servers(&dir);
        assert_eq!(servers.len(), 1);
        assert_eq!(servers["ctx"]["config"]["url"], "https://x/mcp");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn opencode_entry_projects_remote_and_local_with_secrets() {
        let remote = json!({
            "config": {
                "url": "https://mcp.example.com/mcp",
                "headers": {"Authorization": "Bearer ${MCP_CTX_API_KEY}"}
            },
            "secrets": {"MCP_CTX_API_KEY": "sk-live"}
        });
        let entry = opencode_entry("ctx", &remote).unwrap();
        assert_eq!(entry["type"], "remote");
        assert_eq!(entry["url"], "https://mcp.example.com/mcp");
        assert_eq!(entry["oauth"], false);
        assert_eq!(entry["headers"]["Authorization"], "Bearer sk-live");

        let oauth_signed_in = json!({
            "config": {"url": "https://mcp.vercel.com", "auth": "oauth"},
            "secrets": {"MCP_VERCEL_OAUTH_TOKEN": "oauth-access-token"}
        });
        let oauth_entry = opencode_entry("vercel", &oauth_signed_in).unwrap();
        assert_eq!(oauth_entry["url"], "https://mcp.vercel.com");
        assert_eq!(oauth_entry["oauth"], false);
        assert_eq!(oauth_entry["headers"]["Authorization"], "Bearer oauth-access-token");

        let oauth_pending = json!({
            "config": {"url": "https://mcp.vercel.com", "auth": "oauth"},
            "secrets": {}
        });
        let pending_entry = opencode_entry("vercel", &oauth_pending).unwrap();
        assert_eq!(pending_entry["url"], "https://mcp.vercel.com");
        assert!(pending_entry.get("oauth").is_none());
        assert!(pending_entry.get("headers").is_none());

        let local = json!({
            "config": {
                "command": "npx",
                "args": ["-y", "pkg"],
                "env": {"LOG": "debug", "KEY": "${MCP_LOCAL_API_KEY}"},
                "enabled": false
            },
            "secrets": {"MCP_LOCAL_API_KEY": "deep-secret"}
        });
        let entry = opencode_entry("local", &local).unwrap();
        assert_eq!(entry["type"], "local");
        assert_eq!(entry["command"], json!(["npx", "-y", "pkg"]));
        assert_eq!(entry["environment"]["LOG"], "debug");
        assert_eq!(entry["environment"]["KEY"], "deep-secret");
        assert_eq!(entry["disabled"], true);
    }

    #[test]
    fn merge_migrates_legacy_flat_entries_and_preserves_user_config() {
        let existing = json!({
            "theme": "dark",
            "mcp": {
                "timeout": {"startup": 45000},
                "servers": {"mine": {"type": "local", "command": ["tool"]}},
                "old": {"type": "remote", "url": "https://old/mcp"}
            }
        });
        let registry = registry_with(
            "ctx",
            json!({
                "config": {"url": "https://ctx/mcp"},
                "secrets": {"MCP_CTX_API_KEY": "sk"}
            }),
        );
        let out = merge_opencode_config(
            Some(&existing.to_string()),
            Some("http://127.0.0.1:9336/abc"),
            &registry,
        )
        .unwrap();
        let val: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(val["theme"], "dark");
        assert_eq!(val["mcp"]["timeout"]["startup"], 45000);
        assert_eq!(val["mcp"]["servers"]["mine"]["command"][0], "tool");
        assert_eq!(val["mcp"]["servers"]["old"]["url"], "https://old/mcp");
        assert!(val["mcp"].get("old").is_none(), "legacy flat entry moved under servers");
        assert_eq!(val["mcp"]["servers"]["ctx"]["url"], "https://ctx/mcp");
        assert_eq!(val["mcp"]["servers"]["moch-browser"]["url"], "http://127.0.0.1:9336/abc");
        assert_eq!(val["mcp"]["servers"]["moch-browser"]["type"], "remote");
        assert_eq!(val["mcp"]["servers"]["moch-browser"]["oauth"], false);

        // A second seed updates only our entries.
        let again = merge_opencode_config(
            Some(&out),
            Some("http://127.0.0.1:9337/def"),
            &registry,
        )
        .unwrap();
        let val: Value = serde_json::from_str(&again).unwrap();
        assert_eq!(val["mcp"]["servers"]["moch-browser"]["url"], "http://127.0.0.1:9337/def");
        assert_eq!(val["mcp"]["servers"]["mine"]["command"][0], "tool");
        assert!(merge_opencode_config(Some("{broken"), Some("http://x"), &registry).is_err());
    }

    #[test]
    fn browser_only_merge_works_without_a_registry() {
        let empty = Map::new();
        let out = merge_opencode_config(None, Some("http://127.0.0.1:9336/abc"), &empty).unwrap();
        let val: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(val["mcp"]["servers"]["moch-browser"]["url"], "http://127.0.0.1:9336/abc");
    }

    #[test]
    fn host_server_registration_preserves_user_servers() {
        let dir = std::env::temp_dir().join(format!("moch-mcp-hub-host-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            registry_path(&dir),
            r#"{"schema":1,"servers":{"mine":{"config":{"url":"https://x/mcp"},"secrets":{"K":"v"}}}}"#,
        )
        .unwrap();
        let first = upsert_host_server(&dir, "moch-mobile", "http://127.0.0.1:9339/abc");
        assert_eq!(first["ok"], true, "{first}");
        let servers = read_registry_servers(&dir);
        assert_eq!(servers["mine"]["config"]["url"], "https://x/mcp");
        assert_eq!(servers["mine"]["secrets"]["K"], "v");
        assert_eq!(servers["moch-mobile"]["host"], true);
        assert_eq!(servers["moch-mobile"]["config"]["url"], "http://127.0.0.1:9339/abc");
        assert_eq!(servers["moch-mobile"]["config"]["enabled"], true);

        // The projectors pick up host and user records alike.
        let merged = merge_opencode_config(
            Some(&json!({"mcp": {"servers": {"other": {"type": "local", "command": ["x"]}}}}).to_string()),
            None,
            &servers,
        )
        .unwrap();
        let doc: Value = serde_json::from_str(&merged).unwrap();
        assert_eq!(doc["mcp"]["servers"]["moch-mobile"]["url"], "http://127.0.0.1:9339/abc");
        assert_eq!(doc["mcp"]["servers"]["mine"]["url"], "https://x/mcp");
        assert_eq!(doc["mcp"]["servers"]["other"]["command"][0], "x");

        // Refreshing the host URL is idempotent and keeps other records.
        let second = upsert_host_server(&dir, "moch-mobile", "http://127.0.0.1:9444/def");
        assert_eq!(second["ok"], true, "{second}");
        let servers = read_registry_servers(&dir);
        assert_eq!(servers["moch-mobile"]["config"]["url"], "http://127.0.0.1:9444/def");
        assert_eq!(servers["mine"]["config"]["url"], "https://x/mcp");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn host_server_registration_refuses_corrupt_registry() {
        let dir = std::env::temp_dir().join(format!("moch-mcp-hub-host-corrupt-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        fs::write(registry_path(&dir), "{broken").unwrap();
        let out = upsert_host_server(&dir, "moch-mobile", "http://127.0.0.1:9339/abc");
        assert_eq!(out["ok"], false);
        assert_eq!(fs::read_to_string(registry_path(&dir)).unwrap(), "{broken");
        let _ = fs::remove_dir_all(&dir);
    }
}
