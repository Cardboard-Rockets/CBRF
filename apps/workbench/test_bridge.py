"""Portable integration smoke: real Python subprocess, packaged Node core."""
import importlib.util
import os
import pathlib
import sys
import tempfile
import types
import unittest
from unittest import mock


class FakeModule:
    def __init__(self, **kwargs):
        self.version = kwargs["version"]

    def export(self, *_):
        return lambda fn: fn

    def plugin(self, *_, **__):
        return lambda fn: fn


def load_built_plugin():
    sys.modules["grt"] = types.SimpleNamespace(INT=int,
        classes=types.SimpleNamespace(db_query_Editor=object))
    sys.modules["mforms"] = types.SimpleNamespace()
    sys.modules["wb"] = types.SimpleNamespace(DefineModule=FakeModule,
        wbinputs=types.SimpleNamespace(currentSQLEditor=lambda: object()))
    path = pathlib.Path(__file__).parent / "dist" / "cbrf_grt.py"
    spec = importlib.util.spec_from_file_location("cbrf_grt", str(path))
    plugin = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(plugin)
    return plugin


class BridgeSmoke(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.plugin = load_built_plugin()

    def test_protocol(self):
        self.assertEqual(self.plugin._run_bridge({"operation": "ping"}), {"protocol": 1})

    def test_node_discovery_skips_an_older_installation(self):
        with tempfile.TemporaryDirectory() as directory:
            child = pathlib.Path(directory)
            executable = "node.exe" if os.name == "nt" else "node"
            old = str(child / "old" / executable)
            new = str(child / "new" / executable)
            with mock.patch.dict(os.environ, {"PATH": os.pathsep.join(
                    [str(child / "old"), str(child / "new")])}, clear=True), \
                    mock.patch.object(self.plugin.os.path, "isfile",
                                      side_effect=lambda path: path in (old, new)), \
                    mock.patch.object(self.plugin.os, "access", return_value=True), \
                    mock.patch.object(self.plugin.subprocess, "run",
                        side_effect=[types.SimpleNamespace(returncode=0, stdout=b"v20.20.2"),
                                     types.SimpleNamespace(returncode=0, stdout=b"v24.23.0")]) as run:
                self.assertEqual(self.plugin._node(), new)
                self.assertEqual([call.args[0][0] for call in run.call_args_list], [old, new])

    def test_unicode_path_validate(self):
        with tempfile.TemporaryDirectory(prefix="CBRF тест ") as directory:
            path = pathlib.Path(directory) / "файл с пробелами.cbrf"
            path.write_text('fixture_db\n%CBRF 1.0\n|fixture|\n|id\n---\n!"1"\n---\n',
                            encoding="utf-8")
            result = self.plugin._run_bridge({"operation": "validate", "file": str(path)})
            self.assertIn(result.get("status"), ("success", "needs-server"), result)
            self.assertIn("Operation: validate", result["text"])

    def test_remote_plaintext_is_rejected(self):
        result = self.plugin._run_bridge({"operation": "databases",
            "connection": {"host": "192.0.2.1", "port": 3306, "user": "test",
                           "password": "do-not-log-this", "tls": False}})
        self.assertIn("error", result)
        self.assertNotIn("do-not-log-this", repr(result))

    def test_import_confirmation_is_required_before_network_io(self):
        with tempfile.TemporaryDirectory() as directory:
            path = pathlib.Path(directory) / "test.cbrf"
            result = self.plugin._run_bridge({"operation": "import", "file": str(path),
                "connection": {"host": "127.0.0.1", "port": 1, "user": "test",
                               "database": "test", "password": "", "tls": False}})
            self.assertIn("error", result)
            self.assertNotIn("status", result)

    def test_validate_v2_sql_without_a_server(self):
        with tempfile.TemporaryDirectory() as directory:
            path = pathlib.Path(directory) / "v2.cbrf"
            path.write_text("fixture_db\n%CBRF 2.0\nview@view_test\n|AS SELECT 1\n---\n",
                            encoding="utf-8")
            result = self.plugin._run_bridge({"operation": "validate", "file": str(path)})
            self.assertEqual(result.get("status"), "needs-server", result)
            self.assertIn("Operation: validate", result["text"])

    def test_bridge_rejects_malformed_object_and_policy_before_network_io(self):
        connection = {"host": "127.0.0.1", "port": 1, "user": "test",
                      "database": "fixture_db", "password": "do-not-log-this", "tls": False}
        with tempfile.TemporaryDirectory() as directory:
            path = str(pathlib.Path(directory) / "test.cbrf")
            export = {"operation": "export", "file": path, "connection": connection,
                      "version": "2.0", "mode": "structure"}
            dry_run = {"operation": "dry-run", "file": path, "connection": connection}
            for case in (
                dict(export, version="3.0"),
                dict(export, objects=[{"kind": "table", "name": "invalid"}]),
                dict(export, mode="data", objects=[{"kind": "view", "name": "test"}]),
                dict(export, objects=[{"kind": "view", "name": "x", "sql": "unexpected"}]),
                dict(export, objects=[{"kind": "view", "name": "x"}] * 2),
                dict(export, tables=[], objects=[]),
                dict(export, dependencyPolicy="whatever"),
                dict(dry_run, sqlObjectPolicy={"allowExistingTriggers": "true"}),
                dict(dry_run, sqlObjectPolicy={"allowDynamicDependencies": True}),
                dict(dry_run, sqlObjectPolicy={"definer": "someone_else"}),
            ):
                with self.subTest(case=case):
                    result = self.plugin._run_bridge(case)
                    self.assertEqual(result, {"error":
                        "CBRF could not finish. Check the settings and file access."})
                    self.assertNotIn("do-not-log-this", repr(result))


class ExportFlow(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.plugin = load_built_plugin()

    def make_window(self, path, selected=0, stale=False, version=0,
                    mode=2, object_selection=0, stale_objects=False):
        events = []
        window = self.plugin.CbrfWindow.__new__(self.plugin.CbrfWindow)
        window.export = True
        window.busy = False
        window.locale = "en"
        window.journal = "/test/operations"
        window.table_names = ["sample"]
        options = {"host": "localhost", "port": 3306, "user": "test",
                   "database": "fixture_db", "tls": False, "caFile": ""}
        window.table_scope = None if stale else window._scope(options)
        window.connection = lambda _: options
        window.tables = types.SimpleNamespace(get_selected_index=lambda: selected)
        window.mode = types.SimpleNamespace(get_selected_index=lambda: mode)
        window.version = types.SimpleNamespace(get_selected_index=lambda: version)
        window.objects = types.SimpleNamespace(get_selected_index=lambda: object_selection)
        window.object_refs = [{"kind": "view", "name": "with:colon"},
                              {"kind": "procedure", "name": "routine"}]
        window.object_scope = None if stale_objects else window._scope(options)
        window.status = types.SimpleNamespace(set_text=lambda text: events.append(("status", text)))
        window._file_picker = lambda save: events.append(("picker", save)) or path
        window._start = lambda request, _: events.append(("operation", request))
        return window, events

    def test_export_only_asks_destination_when_clicked_and_cancel_does_not_run(self):
        window, events = self.make_window(None)
        window.operate("import")
        self.assertEqual(events, [])
        window.operate("export")
        self.assertEqual(events, [("picker", True)])

    def test_export_uses_selected_destination_table_and_mode(self):
        with tempfile.TemporaryDirectory() as directory:
            path = str(pathlib.Path(directory) / "данные с пробелами.cbrf")
            window, events = self.make_window(path, selected=1)
            window.operate("export")
            self.assertEqual(events[0], ("picker", True))
            self.assertEqual(events[1][0], "operation")
            self.assertEqual(events[1][1]["file"], path)
            self.assertEqual(events[1][1]["tables"], ["sample"])
            self.assertEqual(events[1][1]["mode"], "data")

    def test_no_format_selection_never_falls_through_to_v2(self):
        window, events = self.make_window(None, version=-1)
        window.operate("export")
        self.assertEqual([kind for kind, _ in events], ["status"])

    def test_v2_export_sends_typed_objects_and_no_explicit_tables_for_object_only(self):
        with tempfile.TemporaryDirectory() as directory:
            path = str(pathlib.Path(directory) / "test.cbrf")
            window, events = self.make_window(path, version=1, mode=1, object_selection=3)
            window.operate("export")
            request = events[1][1]
            self.assertEqual(request["version"], "2.0")
            self.assertEqual(request["mode"], "structure")
            self.assertEqual(request["tables"], [])
            self.assertEqual(request["objects"][0], {"kind": "view", "name": "with:colon"})

    def test_data_only_does_not_send_sql_objects(self):
        with tempfile.TemporaryDirectory() as directory:
            path = str(pathlib.Path(directory) / "test.cbrf")
            window, events = self.make_window(path, version=1, mode=2, object_selection=3)
            window.operate("export")
            self.assertNotIn("objects", events[1][1])

    def test_stale_object_selection_stops_before_save_dialog(self):
        window, events = self.make_window(None, version=1, mode=1,
                                          object_selection=2, stale_objects=True)
        window.operate("export")
        self.assertEqual([kind for kind, _ in events], ["status"])

    def test_dependency_choice_is_explicit_and_never_asks_save_path_again(self):
        self.plugin.mforms.ResultOk = 1
        self.plugin.mforms.ResultOther = -1
        for answer, policy in ((0, None), (1, "include"), (-1, "exclude")):
            with self.subTest(answer=answer):
                window, events = self.make_window(None)
                window._render = lambda result: events.append(("report", result))
                self.plugin.mforms.Utilities = types.SimpleNamespace(show_warning=lambda *_: answer)
                request = {"operation": "export", "file": "/existing-request.cbrf"}
                window._confirm_dependencies(request, {"status": "needs-dependency-choice",
                                                        "missingDependencies": ["view:dependent"]})
                self.assertEqual(events[0][0], "report")
                if policy:
                    self.assertEqual(events[1], ("operation", dict(request, dependencyPolicy=policy)))
                else:
                    self.assertEqual(len(events), 1)
                self.assertNotIn("dependencyPolicy", request)

    def test_stale_table_selection_is_rejected_without_opening_save_dialog(self):
        window, events = self.make_window(None, selected=1, stale=True)
        window.operate("export")
        self.assertEqual([kind for kind, _ in events], ["status"])


class ImportFlow(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.plugin = load_built_plugin()

    def test_preview_keeps_header_target_policy_and_requires_approval_to_write(self):
        for approved in (False, True):
            with self.subTest(approved=approved), tempfile.TemporaryDirectory() as directory:
                path = pathlib.Path(directory) / "test.cbrf"
                path.write_text("header_db\n%CBRF 2.0\n", encoding="utf-8")
                window = self.plugin.CbrfWindow.__new__(self.plugin.CbrfWindow)
                window.export = False
                window.busy = False
                window.locale = "en"
                window.journal = "/test/operations"
                window.definer = types.SimpleNamespace(get_selected_index=lambda: 1)
                window.allow_triggers = types.SimpleNamespace(get_active=lambda: True)
                window.file = types.SimpleNamespace(get_string_value=lambda: str(path))
                window.connection = lambda _: {"host": "localhost", "port": 3306,
                                                "user": "tester", "database": ""}
                events, messages = [], []
                window._start = lambda request, next_step: events.append((request, next_step))
                window._render = lambda _: None
                self.plugin.mforms.ResultOk = 1
                self.plugin.mforms.Utilities = types.SimpleNamespace(
                    show_warning=lambda title, detail, *_: messages.append((title, detail)) or int(approved))
                window.operate("import")
                preview, confirm = events[0]
                self.assertEqual(preview["operation"], "dry-run")
                self.assertTrue(preview["preparing"])
                self.assertEqual(preview["sqlObjectPolicy"],
                                 {"definer": "current-user", "allowExistingTriggers": True})
                self.assertFalse(preview["connection"]["database"])
                confirm({"status": "success", "version": "2.0", "database": "header_db",
                         "sha": "a" * 64, "planned": 1})
                self.assertIn("localhost:3306/header_db", messages[0][1])
                self.assertIn("trusted source", messages[0][1])
                self.assertIn("Existing triggers", messages[0][1])
                if approved:
                    execute = events[1][0]
                    self.assertEqual(execute["operation"], "import")
                    self.assertTrue(execute["confirmed"])
                    self.assertEqual(execute["sha"], "a" * 64)
                    self.assertEqual(execute["sqlObjectPolicy"], preview["sqlObjectPolicy"])
                else:
                    self.assertEqual(len(events), 1)


@unittest.skipUnless(os.environ.get("CBRF_WORKBENCH_REAL_TEST") == "yes",
                     "requires the disposable MySQL CI container")
class RealBridgeRoundTrip(unittest.TestCase):
    def test_import_and_export_both_formats_with_typed_v2_dependencies(self):
        self.assertEqual(os.environ.get("CBRF_TEST_ISOLATED"), "yes")
        port = int(os.environ["CBRF_TEST_PORT"])
        self.assertTrue(1 <= port <= 65535)
        plugin = load_built_plugin()
        connection = {"host": "127.0.0.1", "port": port, "user": "root",
                      "database": "cbrf_stage1", "password": "", "tls": False}
        with tempfile.TemporaryDirectory() as directory:
            journal = str(pathlib.Path(directory) / "journal")
            for version, table in (("1.0", "wb_bridge_v1"), ("2.0", "wb_bridge_v2")):
                with self.subTest(version=version):
                    source = pathlib.Path(directory) / (table + ".cbrf")
                    destination = pathlib.Path(directory) / (table + "-exported.cbrf")
                    lines = ["cbrf_stage1", "%CBRF " + version,
                             "@" + table, "|id INT NOT NULL PRIMARY KEY", "---"]
                    if version == "2.0":
                        lines += ["view@wb_bridge_view", "|AS SELECT id FROM wb_bridge_v2", "---"]
                    lines += ["|" + table + "|", "|id", "---", '!"1"', "---", ""]
                    body = "\n".join(lines)
                    source.write_text(body, encoding="utf-8")
                    request = {"file": str(source), "journal": journal,
                               "connection": dict(connection, database="not_the_import_target")}
                    if version == "2.0":
                        request["sqlObjectPolicy"] = {"definer": "current-user",
                                                      "allowExistingTriggers": False}
                    preview = plugin._run_bridge(dict(request, operation="dry-run", preparing=True))
                    self.assertEqual(preview.get("status"), "success", preview)
                    self.assertEqual(preview["version"], version)
                    self.assertEqual(preview["database"], "cbrf_stage1")
                    self.assertEqual(preview["planned"], 1)
                    if version == "2.0":
                        self.assertIn("wb_bridge_view", preview["text"])
                    confirmed = dict(request, operation="import", confirmed=True, sha=preview["sha"])
                    source.write_text(body + "# changed after approval\n", encoding="utf-8")
                    changed = plugin._run_bridge(confirmed)
                    self.assertEqual(changed.get("status"), "failed", changed)
                    source.write_text(body, encoding="utf-8")
                    imported = plugin._run_bridge(confirmed)
                    self.assertEqual(imported.get("status"), "success", imported)
                    if version == "2.0":
                        self.assertIn("Created SQL objects: view:wb_bridge_view", imported["text"])
                        inventory = plugin._run_bridge({"operation": "objects",
                                                        "connection": connection})
                        self.assertIn({"kind": "view", "name": "wb_bridge_view"}, inventory["objects"])
                    export = {"operation": "export", "version": version, "mode": "both",
                              "file": str(destination), "connection": connection,
                              "tables": [table]}
                    if version == "2.0":
                        export.update(tables=[], objects=[{"kind": "view", "name": "wb_bridge_view"}])
                        dependencies = plugin._run_bridge(export)
                        self.assertEqual(dependencies.get("status"), "needs-dependency-choice", dependencies)
                        self.assertTrue(any(table in dep for dep in dependencies["missingDependencies"]))
                        self.assertFalse(destination.exists())
                        export["dependencyPolicy"] = "include"
                    exported = plugin._run_bridge(export)
                    self.assertEqual(exported.get("status"), "success", exported)
                    payload = destination.read_text(encoding="utf-8")
                    self.assertIn("%CBRF " + version, payload)
                    self.assertIn(table, payload)
                    self.assertIn('!"1"', payload)
                    self.assertEqual("view@" in payload, version == "2.0")


if __name__ == "__main__":
    unittest.main()
