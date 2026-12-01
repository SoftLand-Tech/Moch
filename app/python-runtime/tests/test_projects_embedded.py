#!/usr/bin/env python3
"""Embedded-workspace project reality tests — projects.create/tree make REAL directories.

A project created in the mobile app must not be a sqlite-only phantom: with
``MOCH_WORKSPACE`` set (embedded gateway only), creation adopts ``<workspace>/<slug>``
as the primary folder and mkdirs it HOST-side — the guest proot binds that dir at
``/workspace``, so the host dir IS the guest dir. The tree build heals pre-existing
folder-less projects the same way. Without ``MOCH_WORKSPACE`` (desktop/TUI/dashboard)
nothing changes.

Local, stdlib-only bootstrap; run with the hermes venv:
  ~/.hermes/hermes-agent/venv/bin/python tests/test_projects_embedded.py
"""
from __future__ import annotations

import os
import sys
import tempfile
import contextlib
import unittest
from pathlib import Path
from unittest import mock

_TESTS_DIR = Path(__file__).resolve().parent
_PY_RUNTIME = _TESTS_DIR.parent
for _p in (str(_PY_RUNTIME),
           str((_TESTS_DIR.parent.parent / "hermes-src").resolve())):
    if _p not in sys.path:
        sys.path.insert(0, _p)


class TestEmbeddedProjectFolders(unittest.TestCase):
    def setUp(self):
        # Import FIRST: a skip from here must not leak HERMES_HOME pointing
        # at a temp dir whose tearDown then never runs (skipTest in setUp
        # skips tearDown too).
        try:
            import tui_gateway.server as tg
        except ImportError as exc:
            self.skipTest(f"hermes server deps unavailable: {exc}")
        self._tmp = tempfile.TemporaryDirectory()
        tmp = Path(self._tmp.name)
        os.environ["HERMES_HOME"] = str(tmp)
        # Real-hermes-home marker (see test_kanban_rpc): without it the server
        # import rewrites HERMES_HOME to a scratch dir under the machine's ~/.hermes.
        (tmp / "config.yaml").write_text("# test world marker", "utf-8")
        self._saved_ws = os.environ.pop("MOCH_WORKSPACE", None)
        self.tg = tg
        self.home = tmp
        # Stands in for the bound <home>/.hermes/workspace (hermes_boot mkdirs + exports
        # the real one before the gateway starts).
        self.ws = tmp / "ws"
        self.ws.mkdir()
        # The shared launch session-store handle caches per launch home; this suite may
        # have imported the server under another test's home, so re-acquire for ours.
        tg._db = None
        tg._db_error = None

    def tearDown(self):
        self._set_ws(self._saved_ws)
        self._tmp.cleanup()

    def _set_ws(self, value):
        if value is None:
            os.environ.pop("MOCH_WORKSPACE", None)
        else:
            os.environ["MOCH_WORKSPACE"] = value

    def _call(self, method, **params):
        return self.tg._methods[method](1, params)

    def test_create_adopts_workspace_folder_when_embedded(self):
        self._set_ws(str(self.ws))
        res = self._call("projects.create", name="My Cool App!")
        self.assertNotIn("error", res, res)
        proj = res["result"]["project"]
        expected = str(self.ws / "my-cool-app")
        # Host-side mkdir == the guest's /workspace/<slug> thanks to the bind.
        self.assertTrue(os.path.isdir(expected), expected)
        self.assertEqual(proj["primary_path"], expected)
        self.assertEqual([f["path"] for f in proj["folders"]], [expected])
        self.assertTrue(proj["folders"][0]["is_primary"])

    def test_create_without_moch_workspace_is_unchanged(self):
        res = self._call("projects.create", name="Plain")
        self.assertNotIn("error", res, res)
        proj = res["result"]["project"]
        self.assertEqual(proj["folders"], [])
        self.assertIsNone(proj["primary_path"])

    def test_create_with_caller_folders_never_mkdirs(self):
        self._set_ws(str(self.ws))
        # Arbitrary caller paths are never mkdir'd. An unusable external path
        # no longer becomes the primary in embedded mode: a real workspace
        # folder is added as primary so new sessions cannot silently fall back
        # to /workspace.
        phantom = str(self.home / "nonexistent-phantom" / "xyz")
        res = self._call("projects.create", name="WithFolders", folders=[phantom])
        self.assertNotIn("error", res, res)
        proj = res["result"]["project"]
        workspace_folder = str(self.ws / "withfolders")
        self.assertEqual([f["path"] for f in proj["folders"]], [workspace_folder, phantom])
        self.assertEqual(proj["primary_path"], workspace_folder)
        self.assertFalse(os.path.exists(phantom))
        self.assertTrue(os.path.isdir(workspace_folder))

    def test_create_guest_workspace_folder_maps_and_mkdirs(self):
        self._set_ws(str(self.ws))
        res = self._call("projects.create", name="Guest App", folders=["/workspace/guest-app"])
        self.assertNotIn("error", res, res)
        proj = res["result"]["project"]
        expected = str(self.ws / "guest-app")
        self.assertEqual([f["path"] for f in proj["folders"]], [expected])
        self.assertEqual(proj["primary_path"], expected)
        self.assertTrue(os.path.isdir(expected), expected)

    def test_create_guest_workspace_nested_folder_maps(self):
        self._set_ws(str(self.ws))
        res = self._call("projects.create", name="Nested", folders=["/workspace/a/b"])
        self.assertNotIn("error", res, res)
        proj = res["result"]["project"]
        expected = str(self.ws / "a" / "b")
        self.assertEqual(proj["primary_path"], expected)
        self.assertTrue(os.path.isdir(expected), expected)

    def test_create_guest_workspace_root_maps(self):
        self._set_ws(str(self.ws))
        res = self._call("projects.create", name="Root", folders=["/workspace"])
        self.assertNotIn("error", res, res)
        proj = res["result"]["project"]
        # The workspace root is not a per-project workspace; adoption moves
        # the primary to <workspace>/<slug>.
        self.assertEqual(proj["primary_path"], str(self.ws / "root"))

    def test_create_guest_primary_path_maps(self):
        self._set_ws(str(self.ws))
        res = self._call("projects.create", name="Primary", primary_path="/workspace/primary")
        self.assertNotIn("error", res, res)
        proj = res["result"]["project"]
        expected = str(self.ws / "primary")
        self.assertEqual(proj["primary_path"], expected)
        self.assertEqual([f["path"] for f in proj["folders"]], [expected])
        self.assertTrue(os.path.isdir(expected), expected)

    def test_create_guest_escape_stays_verbatim_and_is_not_created(self):
        self._set_ws(str(self.ws))
        escape = "/workspace/../escaped-outside"
        res = self._call("projects.create", name="Escape", folders=[escape])
        self.assertNotIn("error", res, res)
        proj = res["result"]["project"]
        # Never translated/mkdir'd: projects_db's own normalization stores an absolute spelling,
        # but nothing under (or beside) the workspace was created by this path.
        self.assertFalse((self.ws.parent / "escaped-outside").exists())
        self.assertFalse((self.ws / "escaped-outside").exists())

    def test_tree_heals_external_primary_into_workspace(self):
        self._set_ws(str(self.ws))
        external = Path(self._tmp.name) / "external-project"
        external.mkdir()
        project = self._call(
            "projects.create", name="External Project", folders=[str(external)]
        )["result"]["project"]
        expected = str(self.ws / "external-project")
        self.assertEqual(project["primary_path"], expected)
        tree = self._call("projects.tree")
        self.assertNotIn("error", tree, tree)
        node = next(p for p in tree["result"]["projects"] if p["id"] == project["id"])
        self.assertEqual(node["path"], expected)
        self.assertTrue(os.path.isdir(expected))
        # The external folder is kept, but the embedded primary is visible.
        from hermes_cli import projects_db as pdb
        with pdb.connect_closing() as conn:
            healed = pdb.get_project(conn, project["id"])
        self.assertIn(str(external), [f.path for f in healed.folders])

    def test_tree_heals_workspace_root_primary_to_project_dir(self):
        self._set_ws(str(self.ws))
        project = self._call(
            "projects.create", name="Rootly", primary_path="/workspace"
        )["result"]["project"]
        expected = str(self.ws / "rootly")
        # Create already heals; the next tree read is idempotent.
        self.assertEqual(project["primary_path"], expected)
        tree = self._call("projects.tree")
        node = next(p for p in tree["result"]["projects"] if p["id"] == project["id"])
        self.assertEqual(node["path"], expected)
        self.assertTrue(os.path.isdir(expected))

    def test_tree_keeps_a_valid_workspace_primary(self):
        self._set_ws(str(self.ws))
        project = self._call("projects.create", name="Already Good")["result"]["project"]
        first = project["primary_path"]
        tree = self._call("projects.tree")
        node = next(p for p in tree["result"]["projects"] if p["id"] == project["id"])
        self.assertEqual(node["path"], first)
        self.assertEqual(node["path"], str(self.ws / "already-good"))

    def test_create_guest_workspace_symlink_escape_is_not_created(self):
        self._set_ws(str(self.ws))
        outside = Path(self._tmp.name) / "outside"
        outside.mkdir()
        (self.ws / "escape").symlink_to(outside, target_is_directory=True)
        res = self._call("projects.create", name="Symlink Escape",
                         folders=["/workspace/escape/new"])
        self.assertNotIn("error", res, res)
        # The link is inside the workspace, its target is not: refuse to mkdir.
        self.assertFalse((outside / "new").exists())

    def test_session_cwd_accepts_guest_workspace_path(self):
        self._set_ws(str(self.ws))
        target = self.ws / "session-project"
        target.mkdir()
        cwd = self.tg._completion_cwd({"cwd": "/workspace/session-project"})
        self.assertEqual(cwd, str(target))

    def test_create_without_moch_workspace_leaves_guest_path_verbatim(self):
        res = self._call("projects.create", name="NoBind", folders=["/workspace/no-bind"])
        self.assertNotIn("error", res, res)
        proj = res["result"]["project"]
        self.assertEqual(proj["primary_path"], "/workspace/no-bind")
        self.assertFalse((self.ws / "no-bind").exists())

    def test_create_duplicate_names_get_distinct_dirs(self):
        self._set_ws(str(self.ws))
        p1 = self._call("projects.create", name="Test")["result"]["project"]
        p2 = self._call("projects.create", name="Test")["result"]["project"]
        # Distinct DB slugs → distinct dirs; no silent folder sharing between projects.
        self.assertEqual(p1["primary_path"], str(self.ws / "test"))
        self.assertEqual(p2["primary_path"], str(self.ws / "test-2"))
        self.assertTrue(os.path.isdir(str(self.ws / "test")))
        self.assertTrue(os.path.isdir(str(self.ws / "test-2")))

    def test_tree_heals_existing_phantom_project_once(self):
        # Phantom created pre-fix (no MOCH_WORKSPACE): sqlite row, no folder, no dir.
        phantom = self._call("projects.create", name="Old App")["result"]["project"]
        self.assertEqual(phantom["folders"], [])
        self._set_ws(str(self.ws))
        tree = self._call("projects.tree")
        self.assertNotIn("error", tree, tree)
        node = next(p for p in tree["result"]["projects"] if p["id"] == phantom["id"])
        expected = str(self.ws / "old-app")
        self.assertEqual(node["path"], expected)
        self.assertTrue(os.path.isdir(expected), expected)
        # Idempotent: a second read re-adopts nothing (no duplicate folder rows).
        tree2 = self._call("projects.tree")
        node2 = next(p for p in tree2["result"]["projects"] if p["id"] == phantom["id"])
        self.assertEqual(node2["path"], expected)
        from hermes_cli import projects_db as pdb
        with pdb.connect_closing() as conn:
            healed = pdb.get_project(conn, phantom["id"])
        self.assertEqual([f.path for f in healed.folders], [expected])

    # ── project deletion cascades to associated chats ─────────────────────────────────────

    def _make_chat(self, sid, cwd, *, key=None):
        """A stored chat that is visible to the tree (min_message_count=1)."""
        db = self.tg._get_db()
        self.assertIsNotNone(db)
        db.create_session(sid, "mobile", cwd=str(cwd), session_key=key or sid)
        db.append_message(sid, "user", "message for " + sid)
        return sid

    @staticmethod
    def _node(tree, pid):
        return next((p for p in tree["projects"] if p["id"] == pid), None)

    def test_workspace_root_is_home_not_an_auto_project(self):
        self._set_ws(str(self.ws))
        sid = self._make_chat("home-workspace-root-chat", self.ws)
        # Discovery can see the bind root even when it has no selected project;
        # it must not create an unselectable "workspace" sidebar project.
        with mock.patch.object(
            self.tg, "_discover_repos_payload",
            return_value=[{"root": str(self.ws), "label": "Workspace"}],
        ):
            tree = self._call("projects.tree")["result"]
        home = self._node(tree, "__no_project__")
        self.assertIsNotNone(home)
        self.assertIn(sid, home["sessionIds"])
        self.assertFalse(any(
            p.get("path") == str(self.ws) or p.get("label", "").lower() == "workspace"
            for p in tree["projects"]
        ))

    def test_no_cwd_session_stays_home_even_with_a_repo_root_hint(self):
        from tui_gateway import project_tree
        tree = project_tree.build_tree(
            [],
            [{"id": "home-with-repo-hint", "cwd": None, "git_repo_root": str(self.ws / "repo")}],
            [],
            is_junk_root=lambda _path: False,
            is_junk_cwd=lambda _path: False,
            exists=lambda _path: True,
        )
        home = self._node(tree, "__no_project__")
        self.assertIsNotNone(home)
        self.assertEqual(home["sessionIds"], ["home-with-repo-hint"])
        self.assertFalse(any(p.get("path") == str(self.ws / "repo") for p in tree["projects"]))

    def test_mobile_default_cwd_is_not_persisted_as_project_folder(self):
        self.assertIsNone(self.tg._persisted_session_cwd({
            "source": "mobile", "explicit_cwd": False, "cwd": str(self.ws),
        }))
        self.assertEqual(self.tg._persisted_session_cwd({
            "source": "mobile", "explicit_cwd": True, "cwd": str(self.ws / "project"),
        }), str(self.ws / "project"))

    def test_delete_permanently_removes_chats_before_same_folder_recreation(self):
        self._set_ws(str(self.ws))
        project = self._call("projects.create", name="Recreated App")["result"]["project"]
        folder = project["primary_path"]
        self.assertEqual(folder, str(self.ws / "recreated-app"))
        old = self._make_chat("old-detached-chat", folder, key="old-chat-key")
        before = self._call("projects.tree")["result"]
        self.assertEqual(before["detachedSessionIds"], [])
        self.assertIn(old, self._node(before, project["id"])["sessionIds"])

        deleted = self._call("projects.delete", id=project["id"])
        self.assertNotIn("error", deleted, deleted)
        self.assertEqual(deleted["result"]["deletedSessionIds"], [old])
        self.assertIsNone(self.tg._get_db().get_session(old))

        recreated = self._call("projects.create", name="Recreated App")["result"]["project"]
        self.assertEqual(recreated["primary_path"], folder)  # the same generated folder
        fresh = self._make_chat("fresh-chat", folder, key="fresh-chat-key")

        res = self._call("projects.tree")["result"]
        self.assertEqual(res["detachedSessionIds"], [])
        new_ids = self._node(res, recreated["id"])["sessionIds"]
        self.assertIn(fresh, new_ids)
        self.assertNotIn(old, new_ids)
        self.assertIsNone(self._node(res, "__no_project__"))

        drill = self._call("projects.project_sessions", project_id=recreated["id"])
        self.assertNotIn("error", drill, drill)
        self.assertEqual(drill["result"]["detachedSessionIds"], [])
        self.assertNotIn(old, drill["result"]["project"]["sessionIds"])

    def test_delete_snapshot_paginates_past_normal_tree_cap(self):
        self._set_ws(str(self.ws))
        project = self._call("projects.create", name="Bulk App")["result"]["project"]
        old = [self._make_chat("bulk-chat-%d" % i, project["primary_path"]) for i in range(7)]

        # The normal tree RPC keeps its caller limit; the delete snapshot must not reuse it.
        capped = self._call("projects.tree", session_limit=2)["result"]
        self.assertEqual(len(self._node(capped, project["id"])["sessionIds"]), 2)
        # A tiny injectable page size forces several pages in the delete snapshot.
        with mock.patch.object(self.tg, "_DELETE_SNAPSHOT_PAGE_SIZE", 2):
            deleted = self._call("projects.delete", id=project["id"])
        self.assertNotIn("error", deleted, deleted)
        self.assertEqual(set(deleted["result"]["deletedSessionIds"]), set(old))
        self.assertTrue(all(self.tg._get_db().get_session(sid) is None for sid in old))

        recreated = self._call("projects.create", name="Bulk App")["result"]["project"]
        tree = self._call("projects.tree")["result"]
        self.assertEqual(tree["detachedSessionIds"], [])
        self.assertEqual(self._node(tree, recreated["id"])["sessionIds"], [])
        self.assertIsNone(self._node(tree, "__no_project__"))

    def test_deleting_archived_project_also_deletes_its_chats(self):
        self._set_ws(str(self.ws))
        project = self._call("projects.create", name="Archived App")["result"]["project"]
        old = self._make_chat("archived-chat", project["primary_path"])
        self._call("projects.archive", id=project["id"])
        deleted = self._call("projects.delete", id=project["id"])
        self.assertEqual(deleted["result"]["deletedSessionIds"], [old])
        recreated = self._call("projects.create", name="Archived App")["result"]["project"]
        tree = self._call("projects.tree")["result"]
        self.assertEqual(tree["detachedSessionIds"], [])
        self.assertNotIn(old, self._node(tree, recreated["id"])["sessionIds"])
        self.assertIsNone(self.tg._get_db().get_session(old))

    def test_detached_marker_persists_in_projects_db(self):
        from hermes_cli import projects_db as pdb
        # Every open (including a legacy DB) migrates the table in place.
        with pdb.connect_closing() as conn:
            tables = {r["name"] for r in conn.execute(
                "SELECT name FROM sqlite_master WHERE type = 'table'")}
            self.assertIn("detached_sessions", tables)
            self.assertEqual(pdb.mark_detached_sessions(conn, ["chat-a", "chat-b", "chat-a"]), 2)
            self.assertEqual(pdb.mark_detached_sessions(conn, ["chat-a"]), 0)  # idempotent
        # Fresh connections see the markers: this is SQLite state, not a memory cache.
        with pdb.connect_closing() as conn:
            self.assertEqual(pdb.list_detached_session_ids(conn), ["chat-a", "chat-b"])
            self.assertEqual(pdb.clear_detached_sessions(conn, ["chat-a"]), 1)
        with pdb.connect_closing() as conn:
            self.assertEqual(pdb.list_detached_session_ids(conn), ["chat-b"])
            pid = pdb.create_project(conn, name="Atomic Delete")
            self.assertTrue(pdb.delete_project_detaching_sessions(conn, pid, ["chat-c"]))
            self.assertIsNone(pdb.get_project(conn, pid))
            # A stale delete writes no markers (no orphans).
            self.assertFalse(pdb.delete_project_detaching_sessions(conn, "p_stale", ["orphan-chat"]))
        with pdb.connect_closing() as conn:
            self.assertEqual(pdb.list_detached_session_ids(conn), ["chat-b", "chat-c"])

    def test_explicit_workspace_move_clears_detached_marker(self):
        self._set_ws(str(self.ws))
        first = self._call("projects.create", name="Move Away")["result"]["project"]
        # The mobile client sends its stored session ID as session_key.
        old = self._make_chat("moved-chat", first["primary_path"])
        from hermes_cli import projects_db as pdb
        with pdb.connect_closing() as conn:
            pdb.mark_detached_sessions(conn, [old])
            pdb.delete_project(conn, first["id"])
        self._call("projects.create", name="Move Away")  # reclaimed folder, marker remains
        target = self._call("projects.create", name="Move Target")["result"]["project"]
        self.assertEqual(self._call("projects.tree")["result"]["detachedSessionIds"], [old])

        moved = self._call("session.workspace.move", session_key=old,
                           cwd=target["primary_path"])
        self.assertNotIn("error", moved, moved)
        tree = self._call("projects.tree")["result"]
        self.assertEqual(tree["detachedSessionIds"], [])
        self.assertIn(old, self._node(tree, target["id"])["sessionIds"])
        self.assertIsNone(self._node(tree, "__no_project__"))  # no longer homeless

    def test_deleting_detached_chat_clears_marker(self):
        self._set_ws(str(self.ws))
        project = self._call("projects.create", name="Gone Chat")["result"]["project"]
        sid = self._make_chat("deleted-detached-chat", project["primary_path"], key="gone-key")
        from hermes_cli import projects_db as pdb
        with pdb.connect_closing() as conn:
            pdb.mark_detached_sessions(conn, [sid])
            pdb.delete_project(conn, project["id"])
        self.assertEqual(self._call("projects.tree")["result"]["detachedSessionIds"], [sid])

        removed = self._call("session.delete", session_id=sid)
        self.assertNotIn("error", removed, removed)
        tree = self._call("projects.tree")["result"]
        self.assertEqual(tree["detachedSessionIds"], [])
        self.assertIsNone(self._node(tree, "__no_project__"))

    def test_delete_fails_closed_without_session_db(self):
        self._set_ws(str(self.ws))
        project = self._call("projects.create", name="Keep Me")["result"]["project"]

        @contextlib.contextmanager
        def _unavailable(*_args, **_kwargs):
            yield None

        with mock.patch.object(self.tg, "_profile_db", _unavailable):
            res = self._call("projects.delete", id=project["id"])
        self.assertIn("error", res, res)
        from hermes_cli import projects_db as pdb
        with pdb.connect_closing() as conn:
            self.assertIsNotNone(pdb.get_project(conn, project["id"]))
            self.assertEqual(pdb.list_detached_session_ids(conn), [])

    def test_delete_fails_closed_when_snapshot_fails(self):
        self._set_ws(str(self.ws))
        project = self._call("projects.create", name="Keep Me Too")["result"]["project"]
        with mock.patch.object(self.tg, "_build_project_tree",
                               side_effect=RuntimeError("probe boom")):
            res = self._call("projects.delete", id=project["id"])
        self.assertIn("error", res, res)
        from hermes_cli import projects_db as pdb
        with pdb.connect_closing() as conn:
            self.assertIsNotNone(pdb.get_project(conn, project["id"]))
            self.assertEqual(pdb.list_detached_session_ids(conn), [])

    def test_delete_snapshot_includes_archived_hidden_and_empty_chats(self):
        self._set_ws(str(self.ws))
        project = self._call("projects.create", name="Hidden App")["result"]["project"]
        folder = project["primary_path"]
        db = self.tg._get_db()
        archived = self._make_chat("archived-only-chat", folder)
        hidden = self._make_chat("hidden-only-chat", folder)
        empty = db.create_session("empty-draft-chat", "mobile", cwd=folder)
        db.set_session_archived(archived, True)
        db.set_session_hidden(hidden, True)
        # Normal tree visibility stays unchanged: none of these rows are listed.
        before_ids = self._node(self._call("projects.tree")["result"], project["id"])["sessionIds"]
        self.assertNotIn(archived, before_ids)
        self.assertNotIn(hidden, before_ids)
        self.assertNotIn(empty, before_ids)

        deleted = self._call("projects.delete", id=project["id"])
        self.assertNotIn("error", deleted, deleted)
        recreated = self._call("projects.create", name="Hidden App")["result"]["project"]
        tree = self._call("projects.tree")["result"]
        self.assertEqual(set(deleted["result"]["deletedSessionIds"]), {archived, hidden, empty})
        self.assertEqual(tree["detachedSessionIds"], [])
        self.assertEqual(self._node(tree, recreated["id"])["sessionIds"], [])
        self.assertTrue(all(db.get_session(sid) is None for sid in (archived, hidden, empty)))

    def test_marker_cleanup_failure_does_not_fail_workspace_move(self):
        self._set_ws(str(self.ws))
        first = self._call("projects.create", name="Cleanup Move")["result"]["project"]
        old = self._make_chat("cleanup-move-chat", first["primary_path"])
        from hermes_cli import projects_db as pdb
        with pdb.connect_closing() as conn:
            pdb.mark_detached_sessions(conn, [old])
            pdb.delete_project(conn, first["id"])
        target = self._call("projects.create", name="Cleanup Target")["result"]["project"]
        with mock.patch.object(pdb, "clear_detached_sessions",
                               side_effect=RuntimeError("db locked")):
            moved = self._call("session.workspace.move", session_key=old,
                               cwd=target["primary_path"])
        self.assertNotIn("error", moved, moved)
        # The move itself landed even though marker cleanup failed.
        self.assertEqual(self.tg._get_db().get_session(old)["cwd"], target["primary_path"])
        with pdb.connect_closing() as conn:
            self.assertEqual(pdb.list_detached_session_ids(conn), [old])  # marker retained

    def test_marker_cleanup_failure_does_not_fail_session_delete(self):
        self._set_ws(str(self.ws))
        project = self._call("projects.create", name="Cleanup Delete")["result"]["project"]
        sid = self._make_chat("cleanup-delete-chat", project["primary_path"])
        from hermes_cli import projects_db as pdb
        with pdb.connect_closing() as conn:
            pdb.mark_detached_sessions(conn, [sid])
            pdb.delete_project(conn, project["id"])
        with mock.patch.object(pdb, "clear_detached_sessions",
                               side_effect=RuntimeError("db locked")):
            removed = self._call("session.delete", session_id=sid)
        self.assertNotIn("error", removed, removed)
        self.assertIsNone(self.tg._get_db().get_session(sid))  # deletion really happened
        with pdb.connect_closing() as conn:
            self.assertEqual(pdb.list_detached_session_ids(conn), [sid])  # marker retained


if __name__ == "__main__":
    unittest.main(verbosity=2)
