"""Projects RPC surface: per-profile multi-folder workspaces, repo discovery, sidebar tree.
Bodies are rebound onto server.py's globals at install (method_ctx.bind_module)."""

from __future__ import annotations

from .method_ctx import HandlerRegistry, bind_module

_registry = HandlerRegistry()
method = _registry.method


# JSON-RPC error codes: generic failure / id resolved to nothing / invalid argument.
_E_PROJECTS, _E_NO_PROJECT, _E_PROJECT_ARG = 5061, 5062, 5063


class _NoProject(Exception):
    """Raised inside a projects handler when ``params['id']`` resolves to None."""


def _projects_payload(conn) -> dict:
    from hermes_cli import projects_db as pdb
    return {
        "projects": [p.to_dict() for p in pdb.list_projects(conn, include_archived=True)],
        "active_id": pdb.get_active_id(conn)}


def _projects_method(name: str):
    """Register a projects RPC, injecting (pdb, conn) and unifying error mapping; profile-scoped
    so app-global remote mode reads that profile's ``projects.db``."""
    def decorator(fn):
        @method(name)
        @_registry.profile_scoped
        def handler(rid, params: dict) -> dict:
            try:
                from hermes_cli import projects_db as pdb
                with pdb.connect_closing() as conn:
                    return fn(rid, params, pdb, conn)
            except _NoProject:
                return _err(rid, _E_NO_PROJECT, "no such project")
            except ValueError as e:
                return _err(rid, _E_PROJECT_ARG, str(e))
            except Exception as e:
                return _err(rid, _E_PROJECTS, str(e))
        return handler
    return decorator


def _require_project(pdb, conn, params: dict):
    """The project named by ``params['id']`` (or raise ``_NoProject``)."""
    proj = pdb.get_project(conn, str(params.get("id") or ""))
    if proj is None:
        raise _NoProject
    return proj


def _pick(params: dict, *keys: str) -> dict:
    return {k: params.get(k) for k in keys}


def _register_project_mutator(suffix: str, fn_name: str, takes_path: bool, kwargs_of) -> None:
    """``projects.<suffix>``: resolve ``params['id']`` (5062 when missing), call
    ``pdb.<fn_name>(conn, id[, path], **kwargs_of(params))``, answer with the refreshed project."""
    @_projects_method(f"projects.{suffix}")
    def _(rid, params, pdb, conn) -> dict:
        proj = _require_project(pdb, conn, params)
        args = (str(params.get("path") or ""),) if takes_path else ()
        getattr(pdb, fn_name)(conn, proj.id, *args, **kwargs_of(params))
        return _ok(rid, {"project": pdb.get_project(conn, proj.id).to_dict()})


_register_project_mutator(
    "update", "update_project", False,
    lambda p: _pick(p, "name", "description", "icon", "color", "board_slug"))
_register_project_mutator(
    "add_folder", "add_folder", True,
    lambda p: {"label": p.get("label"), "is_primary": bool(p.get("is_primary"))})
_register_project_mutator("remove_folder", "remove_folder", True, lambda p: {})
_register_project_mutator("set_primary", "set_primary", True, lambda p: {})


@_projects_method("projects.list")
def _(rid, params, pdb, conn) -> dict:
    return _ok(rid, _projects_payload(conn))


@_projects_method("projects.get")
def _(rid, params, pdb, conn) -> dict:
    return _ok(rid, {"project": _require_project(pdb, conn, params).to_dict()})


def _embedded_workspace() -> str | None:
    """The HOST dir the guest binds at ``/workspace`` — embedded Moch gateway only, else ``None``.

    ``MOCH_WORKSPACE`` is exported solely by the app's embedded gateway boot (moch/hermes_boot.py);
    desktop/TUI/dashboard deployments never set it, so every workspace-folder synthesis below is a
    no-op there. The Linux guest bind-mounts this exact host dir at ``/workspace`` AND at its own
    host spelling (moch/linux_env.py build_guest_launch), so a plain HOST-side ``os.makedirs`` here
    IS the guest's ``/workspace/<dir>`` — nothing needs to (or may) cross the boundary: this
    process's filesystem is the Android host, so paths outside this dir must never be created.
    """
    ws = str(os.environ.get("MOCH_WORKSPACE") or "").strip()
    return ws or None


def _embedded_folder_arg(raw: object) -> object:
    """Translate a guest-style folder path to the bound workspace; mkdir inside it only.

    ``/workspace`` and ``/workspace/...`` are how the Linux guest spells the app workspace.
    The gateway's own filesystem is the Android host, so those spellings must become the host
    path before ``projects_db`` normalizes/stores them — otherwise the project points at a
    directory that only exists in the guest. A path outside the workspace (or an escape such
    as ``/workspace/../etc``) is returned verbatim and never created.
    """
    from .embedded_paths import guest_workspace_host_path

    host = guest_workspace_host_path(raw)
    if host is None:
        return raw
    try:
        os.makedirs(host, exist_ok=True)  # host mkdir == guest /workspace/<dir> (the bind)
    except OSError:
        logger.debug("embedded project folder mkdir failed", exc_info=True)
    return host


def _project_dir_slug(project) -> str:
    """Dir name for a project's embedded workspace folder: the stored DB slug when slug-shaped.
    The shape check keeps a corrupt ``../``-style slug from ever reaching ``os.makedirs``. A
    NON-conforming slug (hand-edited / foreign-imported row) returns "" — adoption is SKIPPED
    rather than falling back to a name-slug, because a name slug is not uniquified: two corrupt
    rows named "Test" would silently share one folder. Legitimate creates always mint conforming
    unique slugs (``projects_db._slugify`` + ``_unique_slug``), so the fallback path never runs
    for them."""
    import re
    slug = str(project.slug or "").strip()
    if re.fullmatch(r"[a-z0-9][a-z0-9\-_]{0,63}", slug):
        return slug
    return ""


def _usable_embedded_folder(raw: object, ws: str) -> str | None:
    """The folder's HOST path when the guest can actually use it, else None.

    Embedded Moch only binds ``MOCH_WORKSPACE`` (plus scratch/dev/proc), so a
    project path outside it — or the workspace root itself — cannot be a
    per-project workspace. Guest-spelled ``/workspace/...`` paths are mapped to
    the host first. Symlinked escapes are rejected via realpath.
    """
    from .embedded_paths import guest_workspace_host_path

    if not isinstance(raw, str) or not raw.strip():
        return None
    mapped = guest_workspace_host_path(raw) or raw
    host = os.path.abspath(os.path.expanduser(str(mapped)))
    try:
        ws_real = os.path.realpath(os.path.abspath(ws))
        host_real = os.path.realpath(host)
        if host_real != ws_real and not host_real.startswith(ws_real + os.sep):
            return None
        if host_real == ws_real or not os.path.isdir(host_real):
            return None
    except OSError:
        return None
    return host


def _adopt_embedded_project_folder(pdb, conn, project) -> bool:
    """Give a project a usable primary folder inside the embedded workspace.

    Heals three real cases from the field: no folder at all (pre-fix phantom),
    a stale/nonexistent path, and a path the guest cannot see
    (outside ``MOCH_WORKSPACE`` or the workspace root itself). The last case is
    why a selected project could still answer ``/workspace``: its DB path was
    accepted but the session fell back to the runtime default.

    Existing usable folders are never replaced. Otherwise this adds
    ``<workspace>/<slug>`` as the primary folder and mkdirs it host-side; the
    host directory is the guest's ``/workspace/<slug>`` through the bind.
    Best-effort and idempotent.
    """
    ws = _embedded_workspace()
    if not ws:
        return False

    # Already pointing somewhere the guest can use: nothing to heal.
    if _usable_embedded_folder(project.primary_path, ws):
        return False

    # Another folder row may already be a usable workspace path (e.g. a
    # guest-spelled /workspace/... row from an older build). Promote it.
    for folder in project.folders or []:
        path = _usable_embedded_folder(getattr(folder, "path", None), ws)
        if path:
            try:
                pdb.add_folder(conn, project.id, path, is_primary=True)
                return True
            except Exception:
                logger.debug("embedded project folder promotion failed for %s", project.id, exc_info=True)
                return False

    slug = _project_dir_slug(project)
    if not slug:
        logger.warning("project %s has a non-conforming slug %r — skipping embedded folder adoption",
                       project.id, project.slug)
        return False
    path = os.path.join(ws, slug)
    try:
        os.makedirs(path, exist_ok=True)  # host mkdir == guest /workspace/<slug> (the bind)
        pdb.add_folder(conn, project.id, path, is_primary=True)
    except Exception:
        logger.debug("embedded project folder adoption failed for %s", project.id, exc_info=True)
        return False
    return True


@_projects_method("projects.create")
def _(rid, params, pdb, conn) -> dict:
    # Guest spelling (`/workspace/...`) is translated to the host workspace before storage and
    # mkdir'd there (inside the bind only); every other caller path stays verbatim and untouched.
    folders = [_embedded_folder_arg(path) for path in (params.get("folders") or [])]
    create_kwargs = _pick(
        params, "slug", "primary_path", "description", "icon", "color", "board_slug")
    create_kwargs["folders"] = folders
    if params.get("primary_path"):
        create_kwargs["primary_path"] = _embedded_folder_arg(params.get("primary_path"))
    pid = pdb.create_project(
        conn, name=str(params.get("name") or ""), **create_kwargs)
    if params.get("use"):
        pdb.set_active(conn, pid)
    proj = pdb.get_project(conn, pid)
    # Embedded gateway: a folder-less create would be a phantom (see
    # _adopt_embedded_project_folder), so give it a real dir under the bound workspace. The
    # helper self-guards: projects created WITH folders (or a primary_path) come back
    # non-folder-less and are returned exactly as before — their caller paths are never
    # mkdir'd, since this process's fs is the Android host, not the guest.
    if proj is not None and _adopt_embedded_project_folder(pdb, conn, proj):
        proj = pdb.get_project(conn, pid)  # adoption added the primary folder; re-read
    return _ok(rid, {"project": proj.to_dict() if proj else None})


@_projects_method("projects.archive")
def _(rid, params, pdb, conn) -> dict:
    proj = _require_project(pdb, conn, params)
    (pdb.restore_project if params.get("restore") else pdb.archive_project)(conn, proj.id)
    return _ok(rid, _projects_payload(conn))


@_projects_method("projects.delete")
def _(rid, params, pdb, conn) -> dict:
    project = _require_project(pdb, conn, params)
    # Snapshot the chats BEFORE the project (and its folders) disappear. Project deletion
    # means deleting those chats and their histories too; the Home bucket is not a recycle bin.
    # FAIL CLOSED: an empty/incomplete snapshot must never be mistaken for a project
    # with no chats.
    session_ids: list[str] | None = None
    deleted_session_ids: list[str] = []
    try:
        with _profile_db(params, writer=True) as db:
            if db is None:
                return _err(rid, 5036, "session store unavailable; project not deleted")
            tree, _active = _build_project_tree(
                db, preview_limit=0, hydrate=False, session_limit=None,  # every chat, not the tree display cap
                include_discovered=False,
                # Archived projects are hidden from the normal tree, but deleting one
                # must still delete the chats it owns. Group it as active in-memory.
                force_project=project.to_dict() if project.archived else None)
            node = next((p for p in tree["projects"] if p["id"] == project.id), None)
            session_ids = list(node.get("sessionIds") or []) if node else []
            deleted_session_ids = db.get_sessions_delete_targets(session_ids)
    except Exception as e:
        return _err(rid, 5061, f"could not snapshot project chats; project not deleted: {e}")

    # A project's empty or active drafts may still have live runtime handles. Close only
    # handles whose stored keys are in this project's snapshot, using the same lifecycle
    # path as session.close before removing their durable rows.
    live_ids: list[str] = []
    delete_set = set(deleted_session_ids)
    with _session_resume_lock:
        with _sessions_lock:
            live_ids = [
                sid for sid, session in _sessions.items()
                if str(session.get("session_key") or "") in delete_set
            ]
        popped_sessions = []
        for sid in live_ids:
            if (session := _pop_session_by_id(sid)) is not None:
                popped_sessions.append(session)
    for session in popped_sessions:
        _teardown_popped_session(session, end_reason="tui_close")

    # The session DB owns messages, delegates, FTS rows and transcript files. Delete them
    # before the project row; if a storage failure occurs, keep the project instead of
    # silently moving its chats to Home. The DB bulk method is transactional.
    deleted_session_ids = sorted(set(deleted_session_ids))
    try:
        with _profile_db(params, writer=True) as db:
            if db is None:
                return _err(rid, 5036, "session store unavailable; project not deleted")
            from pathlib import Path
            from hermes_constants import get_hermes_home

            profile_home = _profile_home((params.get("profile") or "").strip() or None)
            home = Path(profile_home) if profile_home is not None else get_hermes_home()
            if deleted_session_ids:
                db.delete_sessions(deleted_session_ids, sessions_dir=home / "sessions")
    except Exception as e:
        return _err(rid, 5036, f"could not delete project chats; project not deleted: {e}")

    # Historical detach markers are obsolete once their stored rows are deleted.
    if deleted_session_ids:
        pdb.clear_detached_sessions(conn, deleted_session_ids)
    if not pdb.delete_project(conn, project.id):
        return _err(rid, _E_NO_PROJECT, "project no longer exists")
    if pdb.get_active_id(conn) == project.id:
        pdb.set_active(conn, None)
    result = _projects_payload(conn)
    result["deletedSessionIds"] = deleted_session_ids
    return _ok(rid, result)


def _clear_detached_session_marker(session_id: str, profile_home=None) -> bool:
    """Forget an explicit detach when a chat is reassigned/moved or deleted.

    Only an explicit session.workspace.move (or a session deletion) does this;
    creating another project at the old path never touches the marker. The marker
    lives in the profile projects.db, so bind the same profile scope as the route.
    Cleanup is best-effort: it logs and returns False instead of raising, so it can
    never turn an already-applied move/delete into an RPC failure.
    """
    sid = str(session_id or "").strip()
    if not sid:
        return True
    try:
        from hermes_cli import projects_db as pdb
        home = str(profile_home) if profile_home is not None else None
        with _session_profile_runtime_scope({"profile_home": home}):
            with pdb.connect_closing() as conn:
                pdb.clear_detached_sessions(conn, [sid])
        return True
    except Exception as exc:
        logger.warning("failed to clear detach marker for %s: %s", sid, exc)
        return False


@_projects_method("projects.set_active")
def _(rid, params, pdb, conn) -> dict:
    pdb.set_active(conn, _require_project(pdb, conn, params).id if params.get("id") else None)
    return _ok(rid, {"active_id": pdb.get_active_id(conn)})


@_projects_method("projects.for_cwd")
def _(rid, params, pdb, conn) -> dict:
    cwd = _completion_cwd(
        {"cwd": str(params.get("cwd") or "").strip()} if params.get("cwd") else {})
    proj = pdb.project_for_path(conn, cwd)
    return _ok(rid, {
        "project": proj.to_dict() if proj else None, "cwd": cwd,
        "branch": git_probe.branch(cwd)})


def _non_workspace_dirs() -> set[str]:
    """Never-a-workspace dirs: ``/``, the user's home, the dir homes live in, plus both POSIX
    spellings on every host (remote shells hand back Linux paths; promoting one mints a
    catch-all project)."""
    home = os.path.realpath(os.path.expanduser("~"))
    candidates = (os.sep, home, os.path.dirname(home), "/home", "/Users")
    return {os.path.normcase(os.path.realpath(path)) for path in candidates if path}


def _is_embedded_workspace_root(path: str) -> bool:
    """The app's default workspace root is Home, not an auto-project.

    Only the exact bind root is excluded. Real subfolders under it remain
    eligible projects; guest ``/workspace`` and host spellings compare equal.
    """
    ws = _embedded_workspace()
    if not ws or not path:
        return False
    try:
        from .embedded_paths import guest_workspace_host_path

        mapped = guest_workspace_host_path(path) or path
        target_real = os.path.normcase(os.path.realpath(os.path.abspath(os.path.expanduser(str(mapped)))))
        workspace_real = os.path.normcase(os.path.realpath(os.path.abspath(os.path.expanduser(ws))))
        return target_real == workspace_real
    except (OSError, ValueError):
        return False


def _is_repo_junk(root: str) -> bool:
    """A git root never auto-surfaced as a project: a non-workspace dir or anything under
    HERMES_HOME. User-created projects pointing there are still honored."""
    if not root or _is_embedded_workspace_root(root):
        return True
    from hermes_constants import get_hermes_home
    real = os.path.realpath(root)
    hermes_home = os.path.realpath(str(get_hermes_home()))
    return (
        os.path.normcase(real) in _non_workspace_dirs()
        or real == hermes_home
        or real.startswith(hermes_home + os.sep))


def _is_session_cwd_junk(cwd: str) -> bool:
    """A non-git cwd that stays in flat Recents. A DESCENDANT of HERMES_HOME may be an
    intentional prose/data workspace, so only HERMES_HOME itself is excluded here."""
    if not cwd:
        return True
    from hermes_constants import get_hermes_home
    real = os.path.normcase(os.path.realpath(cwd))
    hermes_home = os.path.normcase(os.path.realpath(str(get_hermes_home())))
    return real in _non_workspace_dirs() or real == hermes_home or _is_embedded_workspace_root(cwd)


def _repo_discovery_policy(raw: dict | None = None) -> dict:
    """Return the effective, profile-local Desktop repository scan policy."""
    from hermes_cli.config import DEFAULT_CONFIG
    defaults = DEFAULT_CONFIG["desktop"]
    source = raw if isinstance(raw, dict) else (_load_cfg().get("desktop") or {})
    if not isinstance(source, dict):
        source = {}

    def _get(short: str, long: str):
        return source.get(short, source.get(long, defaults[long]))

    def _paths(short: str, long: str) -> list[str]:
        values = _get(short, long)
        if not isinstance(values, list):
            return list(defaults[long])
        return [v.strip() for v in values if isinstance(v, str) and v.strip()]
    enabled = _get("enabled", "repo_scan_enabled")
    return {
        "enabled": enabled if isinstance(enabled, bool) else defaults["repo_scan_enabled"],
        "roots": _paths("roots", "repo_scan_roots"),
        "exclude_paths": _paths("exclude_paths", "repo_scan_exclude_paths")}


def _repo_discovery_policy_key(policy: dict) -> str:
    def _paths(values: list[str]) -> list[str]:
        home = os.path.expanduser("~")
        return sorted({
            os.path.normcase(os.path.abspath(os.path.join(home, os.path.expanduser(v))))
            for v in values})
    canonical = {
        "enabled": bool(policy["enabled"]), "roots": _paths(policy["roots"]),
        "exclude_paths": _paths(policy["exclude_paths"])}
    return json.dumps(canonical, sort_keys=True, separators=(",", ":"))


def _repo_discovery_policy_is_default(policy: dict) -> bool:
    from hermes_cli.config import DEFAULT_CONFIG
    return _repo_discovery_policy_key(policy) == _repo_discovery_policy_key(
        _repo_discovery_policy(DEFAULT_CONFIG["desktop"]))


def _scan_discovered_repos_remote(conn, policy: dict) -> bool:
    """Backend-side disk scan of the policy roots into the discovery cache. Best-effort:
    failures log and leave the cache untouched. True only when the scan is authoritative
    (every root walked to completion, cap not hit) — only then is the cache write
    ``replace=True``; a partial/errored scan must MERGE, or a failed refresh blanks the sidebar.

    The desktop's native repo scan only runs on the local filesystem. On a remote gateway connection the
    host must scan its own disk so repos with zero Hermes sessions still appear in the sidebar (#81723).
    Mirrors the desktop's behavior: walk each root (bounded depth), find `.git` directories, record (root,
    label) pairs into the discovery cache.
    See #81723.
    """
    from hermes_cli import projects_db as pdb
    roots = policy.get("roots") or []
    excludes = policy.get("exclude_paths") or []
    pairs: list[tuple[str, str | None]] = []
    seen: set[str] = set()
    authoritative = True

    def _is_excluded(path: str) -> bool:
        return any(
            path == ex or path.startswith(ex.rstrip("/\\") + os.sep) for ex in excludes if ex)
    for root in roots:
        if not os.path.isdir(root):
            # `os.walk` on a missing root yields nothing; an unmounted volume must not wipe.
            authoritative = False
            logger.debug("discover_repos scan root missing, skipping: %s", root)
            continue
        try:
            for dirpath, dirnames, _filenames in os.walk(root):
                if _is_excluded(dirpath):
                    dirnames[:] = []
                elif ".git" in dirnames:  # check BEFORE pruning hidden dirs — `.git` is hidden
                    if dirpath not in seen:
                        seen.add(dirpath)
                        pairs.append((dirpath, os.path.basename(dirpath)))
                    dirnames[:] = []  # don't hunt nested repos inside a repo
                else:
                    dirnames[:] = [
                        d for d in dirnames if not d.startswith(".") and d != "node_modules"]
                if len(pairs) >= 500:
                    break
        except Exception:
            authoritative = False
            logger.debug("discover_repos scan failed for root %s", root, exc_info=True)
        if len(pairs) >= 500:  # cap hit: the walk didn't cover the full roots
            authoritative = False
            break
    if pairs:
        try:
            pdb.record_discovered_repos(
                conn, pairs, replace=authoritative, policy_key=_repo_discovery_policy_key(policy))
        except Exception:
            logger.debug("discover_repos cache write failed", exc_info=True)
            authoritative = False
    return authoritative


def _discover_repos_payload(
    db, *, conn=None, backfill: bool = True, include_cached: bool = True) -> list[dict]:
    """Merge cached filesystem-scanned repos with session-derived roots, junk-filtered, with
    session totals. ``backfill`` persists resolved roots onto session rows — kept OFF the
    per-turn tree path and done only on explicit refresh."""
    repos: dict[str, dict] = {}

    def _agg(root: str) -> dict:
        return repos.setdefault(
            root, {"root": root, "label": "", "sessions": 0, "last_active": 0.0})
    cwd_rows = list(db.distinct_session_cwds())
    # Parallel-warm the per-cwd git probes so a cold first paint doesn't serialize them.
    git_probe.warm_roots(str(r.get("cwd") or "") for r in cwd_rows)
    cwd_to_root: dict[str, str] = {}
    for row in cwd_rows:
        cwd = str(row.get("cwd") or "")
        root = git_probe.common_repo_root(cwd)
        if not root:
            continue
        cwd_to_root[cwd] = root
        if _is_repo_junk(root):
            continue
        agg = _agg(root)
        agg["sessions"] += int(row.get("sessions") or 0)
        agg["last_active"] = max(agg["last_active"], float(row.get("last_active") or 0))
    # A read-only handle (foreign-profile RPC) must not attempt the persistence write: it would
    # raise and be swallowed here, silently dropping the backfill. That profile's own gateway
    # backfills on its own refreshes.
    if backfill and not getattr(db, "read_only", False):
        try:
            db.backfill_repo_roots(cwd_to_root)
        except Exception:
            logger.debug("failed to backfill repo roots", exc_info=True)
    if include_cached:
        # `last_seen` is scan time, not user activity — never fold it into `last_active`.
        try:
            from hermes_cli import projects_db as pdb
            with (contextlib.nullcontext(conn) if conn is not None else pdb.connect_closing()) as c:
                for entry in pdb.list_discovered_repos(c):
                    root = str(entry.get("root") or "")
                    if root and not _is_repo_junk(root):
                        agg = _agg(root)
                        if entry.get("label"):
                            agg["label"] = entry["label"]
        except Exception:
            logger.debug("failed to read discovered repo cache", exc_info=True)
    out = sorted(repos.values(), key=lambda r: r["last_active"], reverse=True)
    for r in out:
        r["label"] = r["label"] or os.path.basename(r["root"].rstrip("/\\")) or r["root"]
    return out


# Not user conversations; subagent/compression children are dropped by include_children=False.
_PROJECT_TREE_EXCLUDED_SOURCES = ["cron", "kanban", "oneshot"]
# Delete-time snapshot only: page through ALL sessions in bounded chunks so a large
# history is fully detached. Lowered by tests to exercise pagination past the cap.
_DELETE_SNAPSHOT_PAGE_SIZE = 500


def _project_tree_row(r: dict) -> dict:
    """Project a SessionDB row to the minimal shape the sidebar renders (grouping fields +
    what ``SidebarSessionRow`` reads), minus the heavy columns."""
    row = {k: r.get(k) for k in (
        "id", "_lineage_root_id", "_lineage_ids", "parent_session_id", "title", "preview")}
    row.update(
        started_at=r.get("started_at") or 0, ended_at=r.get("ended_at"),
        last_active=r.get("last_active") or r.get("started_at") or 0,
        source=r.get("source"), archived=bool(r.get("archived")),
        **{k: r.get(k) or 0 for k in (
            "message_count", "tool_call_count", "input_tokens", "output_tokens")},
        **{k: r.get(k) for k in ("actual_cost_usd", "estimated_cost_usd", "model")},
        is_active=False, **{k: r.get(k) for k in ("cwd", "git_branch", "git_repo_root")})
    return row


def _project_tree_inputs(
    db, session_limit: int | None, *, include_discovered: bool
) -> tuple[list[dict], list[dict], list[dict], str | None, list[str]]:
    """Gather (sessions, projects, discovered_repos, active_id, detached_ids) for build_tree.

    ``include_discovered`` is the zero-session-repo overview tier; drill-in skips it (and
    the distinct-cwd scan + git probes) on that per-turn path. An integer ``session_limit``
    is the normal (capped) tree API; ``None`` pages through every session for the delete
    snapshot, with identical filters and ordering.
    """
    # compact_rows: selecting the system-prompt blob only to drop it costs tens of MB of reads.
    list_kwargs = dict(
        order_by_last_active=True, min_message_count=1, include_children=False,
        exclude_sources=_PROJECT_TREE_EXCLUDED_SOURCES, include_archived=False, compact_rows=True)
    if session_limit is None:
        # Delete snapshot ONLY: include every session class that can resurface after a
        # same-path recreation - archived/hidden chats, zero-message drafts and children.
        # The capped tree path below keeps its original visibility filters untouched.
        snapshot_kwargs = {**list_kwargs, "min_message_count": 0, "include_children": True,
                           "include_hidden": True, "include_archived": True}
        rows: list[dict] = []
        offset = 0
        page_size = max(1, int(_DELETE_SNAPSHOT_PAGE_SIZE))
        while True:
            page = db.list_sessions_rich(limit=page_size, offset=offset, **snapshot_kwargs)
            rows.extend(page)
            if len(page) < page_size:
                break
            offset += len(page)
    else:
        rows = db.list_sessions_rich(limit=session_limit, offset=0, **list_kwargs)
    sessions = [_project_tree_row(r) for r in rows]
    # Parallel-warm the git cache so build_tree's resolver doesn't cold-probe each cwd in turn.
    git_probe.warm_roots(s["cwd"] for s in sessions if s.get("cwd"))
    from hermes_cli import projects_db as pdb
    policy = _repo_discovery_policy()
    policy_key = _repo_discovery_policy_key(policy)
    with pdb.connect_closing() as conn:
        if include_discovered:
            pdb.reconcile_discovered_repos_policy(
                conn, policy_key, preserve_unversioned=_repo_discovery_policy_is_default(policy))
        rows = pdb.list_projects(conn)
        # Heal phantom projects (embedded only — see _adopt_embedded_project_folder): pre-fix
        # rows have no folder and no directory, so this adopts <workspace>/<slug> + mkdirs it
        # on the next tree read. Adoption writes folder rows, so snapshot the dicts only after
        # it ran; archived phantoms aren't listed and are healed on their first read after
        # restore. Each adoption fires once — afterwards the project has a folder.
        adopted = False
        for row in rows:
            if _adopt_embedded_project_folder(pdb, conn, row):
                adopted = True
        if adopted:
            rows = pdb.list_projects(conn)
        projects = [p.to_dict() for p in rows]
        active_id = pdb.get_active_id(conn)
        # Persistent detach markers clear only on explicit reassignment/deletion, never
        # because a new project now owns the old folder.
        detached_ids = pdb.list_detached_session_ids(conn)
        # backfill stays off the hot tree path — grouping uses the live resolver.
        discovered = []
        if include_discovered:
            discovered = _discover_repos_payload(
                db, conn=conn, backfill=False, include_cached=policy["enabled"])
    return sessions, projects, discovered, active_id, detached_ids


# Per-build memo for `_dir_exists_cached`; cleared by every `_build_project_tree`.
_DIR_EXISTS_CACHE: dict[str, bool] = {}


def _dir_exists_cached(path: str) -> bool:
    """``os.path.isdir`` memoized per build — ``build_tree`` asks per SESSION, not per path."""
    hit = _DIR_EXISTS_CACHE.get(path)
    if hit is None:
        hit = _DIR_EXISTS_CACHE[path] = os.path.isdir(path)
    return hit


def _build_project_tree(
    db, *, preview_limit: int, hydrate: bool, session_limit: int | None, include_discovered: bool,
    force_project: dict | None = None
) -> tuple[dict, str | None]:
    """Gather inputs and run the one authoritative builder. Returns (tree, active_id).

    ``force_project`` temporarily includes an archived project in the grouping input
    (delete-time snapshot only; nothing is written back to the project store). A
    ``None`` session_limit collects every session instead of the normal tree cap.
    """
    from tui_gateway import project_tree
    _DIR_EXISTS_CACHE.clear()
    sessions, projects, discovered, active_id, detached_ids = _project_tree_inputs(
        db, session_limit, include_discovered=include_discovered)
    if force_project is not None:
        projects = [p for p in projects if p.get("id") != force_project.get("id")]
        projects.append({**force_project, "archived": False})
    # build_tree also resolves declared project folders and discovered roots — warm them too.
    git_probe.warm_roots(
        [str(f.get("path") or "") for p in projects for f in (p.get("folders") or [])]
        + [str(r.get("root") or "") for r in discovered])
    tree = project_tree.build_tree(
        projects, sessions, discovered, git_probe.resolve, preview_limit=preview_limit,
        hydrate=hydrate, is_junk_root=_is_repo_junk, is_junk_cwd=_is_session_cwd_junk,
        exists=_dir_exists_cached, detached_session_ids=set(detached_ids))
    return tree, active_id


def register(server) -> None:
    """Publish this module's helpers + handlers onto ``server``, rebound to its globals."""
    bind_module(globals(), server, skip=("_",))
