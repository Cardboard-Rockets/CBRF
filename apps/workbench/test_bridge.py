"""Portable integration smoke: real Python subprocess, packaged Node core."""
import importlib.util
import pathlib
import sys
import tempfile
import types
import unittest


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


class ExportFlow(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.plugin = load_built_plugin()

    def make_window(self, path, selected=0, stale=False):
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
        window.mode = types.SimpleNamespace(get_selected_index=lambda: 2)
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

    def test_stale_table_selection_is_rejected_without_opening_save_dialog(self):
        window, events = self.make_window(None, selected=1, stale=True)
        window.operate("export")
        self.assertEqual([kind for kind, _ in events], ["status"])


if __name__ == "__main__":
    unittest.main()
