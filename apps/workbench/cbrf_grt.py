# -*- coding: utf-8 -*-
"""CBRF Workbench plugin. Run build.mjs to generate the installable module."""
import base64
import gzip
import hashlib
import json
import locale
import os
import subprocess
import tempfile
import threading
from functools import partial

import grt
import mforms
from wb import DefineModule, wbinputs

_VERSION = __CBRF_PLUGIN_VERSION__
ModuleInfo = DefineModule(name="CbrfWorkbench", author="Cardboard Rockets",
                          version=_VERSION)
_ENGINE = """__CBRF_ENGINE_PAYLOAD__"""
_ENGINE_HASH = "__CBRF_ENGINE_SHA256__"
_MODES = ["both", "structure", "data"]
_WINDOWS = set()


def _node():
    suffix = "node.exe" if os.name == "nt" else "node"
    if os.name == "nt":
        candidates = [os.path.join(os.environ[key], "nodejs", suffix)
                      for key in ("ProgramFiles", "ProgramW6432", "ProgramFiles(x86)")
                      if os.environ.get(key)]
    else:
        candidates = ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"]
    cwd = os.path.normcase(os.path.realpath(os.getcwd()))
    candidates.extend(os.path.join(folder, suffix) for folder in
                      os.environ.get("PATH", "").split(os.pathsep)
                      if os.path.isabs(folder) and os.path.normcase(os.path.realpath(folder)) != cwd)
    for entry in candidates:
        if os.path.isabs(entry) and os.path.isfile(entry) and os.access(entry, os.X_OK):
            return entry
    return None


def _run_bridge(request):
    node = _node()
    if not node:
        return {"error": "Node.js 24+ was not found. Install it and restart Workbench."}
    env = dict(os.environ)
    env.pop("NODE_OPTIONS", None)
    env.pop("NODE_PATH", None)
    try:
        bundle = gzip.decompress(base64.b64decode(_ENGINE))
        if hashlib.sha256(bundle).hexdigest() != _ENGINE_HASH:
            return {"error": "The embedded CBRF engine failed its integrity check."}
        with tempfile.TemporaryDirectory(prefix="cbrf-engine-") as directory:
            script = os.path.join(directory, "engine.cjs")
            with open(script, "wb") as target:
                target.write(bundle)
            result = subprocess.run(
                [node, script], cwd=directory, env=env, shell=False,
                input=json.dumps(request, ensure_ascii=True).encode("utf-8"),
                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
            if result.returncode == 0:
                value = json.loads(result.stdout.decode("utf-8"))
                if isinstance(value, dict):
                    return value
    except (OSError, ValueError, UnicodeError):
        pass
    return {"error": "The CBRF engine stopped or could not start. Check Node.js 24+. "
            "If an import was running, verify the database before retrying."}


class CbrfWindow:
    def __init__(self, editor=None, export=False):
        self.export = export
        self.table_names = []
        self.table_scope = None
        self.form = mforms.Form(None, mforms.FormResizable)
        self.form.set_title("CBRF Export" if export else "CBRF Import")
        self.form.set_size(760, 650)
        self.busy = False
        self.ca_path = ""
        self.journal = os.path.join(os.path.expanduser("~"), ".cbrf-workbench", "operations")
        self.locale = "ru" if (locale.getlocale()[0] or "").lower().startswith("ru") else "en"
        self.controls = []
        self.root = mforms.newBox(False)
        self.root.set_padding(14)
        self.root.set_spacing(8)
        self.root.add(mforms.newLabel(
            "CBRF uses a separate MySQL connection. The password is not saved."), False, True)
        host, port, user, schema = "127.0.0.1", "3306", "", ""
        driver_notice = None
        if editor is not None and editor.connection:
            conn = editor.connection
            if conn.driver.name == "MysqlNative":
                host = str(conn.parameterValues["hostName"] or host)
                port = str(conn.parameterValues["port"] or port)
                user = str(conn.parameterValues["userName"] or "")
                schema = str(editor.defaultSchema or "")
            else:
                driver_notice = "The open session uses SSH or a socket; enter a direct TCP endpoint."
        if driver_notice:
            self.root.add(mforms.newLabel(driver_notice), False, True)
        self.host = self.entry("Host", host)
        self.port = self.entry("Port", port)
        self.user = self.entry("User", user)
        self.password = self.entry("Password", "", mforms.PasswordEntry)
        if export:
            self.schema = self.entry("Database", schema)
            self.button(self.entry_row, "List databases...", self.choose_database, False)
        else:
            self.root.add(mforms.newLabel(
                "Import uses the database named in the first line of the CBRF file."),
                False, True)
        self.security = mforms.newSelector()
        self.security.add_items(["Verified TLS", "Local plaintext only"])
        self.security.set_selected(0)
        row = self.row("Security")
        row.add(self.security, True, True)
        self.controls.append(self.security)
        self.ca = self.button(row, "Choose CA...", self.choose_ca, False)
        self.ca_label = mforms.newLabel("")
        self.root.add(self.ca_label, False, True)
        if export:
            self.mode = mforms.newSelector()
            self.mode.add_items(["Structure and data", "Structure only", "Data only"])
            self.mode.set_selected(0)
            self.row("Export mode").add(self.mode, True, True)
            self.controls.append(self.mode)
            self.tables = mforms.newSelector()
            self.tables.add_item("All visible tables")
            self.tables.set_selected(0)
            row = self.row("Tables")
            row.add(self.tables, True, True)
            self.controls.append(self.tables)
            self.button(row, "List tables...", self.choose_tables, False)
        else:
            self.file = self.entry("CBRF file", "")
            self.file.set_read_only(True)
            self.button(self.entry_row, "Open...", self.choose_file, False)
        actions = mforms.newBox(True)
        actions.set_spacing(6)
        self.root.add(actions, False, True)
        operations = ([("Export", "export")] if export else
                      [("Validate", "validate"), ("Dry Run", "dry-run"), ("Import", "import")])
        for label, kind in operations:
            self.button(actions, label, partial(self.operate, kind), False)
        self.button(actions, "Close", self.close, False)
        self.status = mforms.newLabel("Ready")
        self.root.add(self.status, False, True)
        self.report = mforms.newTextBox(mforms.BothScrollBars)
        self.report.set_read_only(True)
        self.report.set_monospaced(True)
        self.root.add(self.report, True, True)
        self.form.set_content(self.root)
        self.form.set_on_close(lambda: not self.busy)
        self.form.add_closed_callback(self._closed)

    def row(self, title):
        row = mforms.newBox(True)
        row.set_spacing(8)
        label = mforms.newLabel(title)
        label.set_size(105, -1)
        row.add(label, False, True)
        self.root.add(row, False, True)
        return row

    def button(self, row, label, callback, expand):
        widget = mforms.newButton()
        widget.set_text(label)
        widget.add_clicked_callback(callback)
        row.add(widget, expand, True)
        self.controls.append(widget)
        return widget

    def entry(self, label, value, kind=None):
        row = self.row(label)
        field = mforms.newTextEntry() if kind is None else mforms.newTextEntry(kind)
        field.set_value(value)
        row.add(field, True, True)
        self.controls.append(field)
        self.entry_row = row
        return field

    def choose_ca(self):
        picker = mforms.newFileChooser(self.form, mforms.OpenFile)
        picker.set_title("Choose a trusted MySQL CA certificate")
        if picker.run_modal():
            self.ca_path = picker.get_path()
            self.ca_label.set_text(os.path.basename(self.ca_path))

    def _file_picker(self, save):
        picker = mforms.newFileChooser(self.form, mforms.SaveFile if save else mforms.OpenFile)
        picker.set_title("Save CBRF file" if save else "Open CBRF file")
        picker.set_extensions("CBRF (*.cbrf)|*.cbrf", "cbrf", False)
        if not picker.run_modal():
            return None
        path = picker.get_path()
        if not path:
            return None
        if save and not path.lower().endswith(".cbrf"):
            path += ".cbrf"
        return path

    def choose_file(self):
        path = self._file_picker(False)
        if path:
            self.file.set_value(path)

    def choose_tables(self):
        config = self.connection(True)
        if config is not None:
            scope = self._scope(config)
            self._start({"operation": "tables", "locale": self.locale,
                         "connection": config}, partial(self._show_tables, scope))

    @staticmethod
    def _scope(config):
        return tuple(config[key] for key in ("host", "port", "user", "database", "tls", "caFile"))

    def _show_tables(self, scope, result):
        self.tables.clear()
        self.tables.add_item("All visible tables")
        self.tables.set_selected(0)
        self.table_names = []
        self.table_scope = None
        if "error" in result:
            self._render(result)
            return
        self.table_names = result.get("tables", [])
        self.table_scope = scope
        self.tables.add_items(["{} (with dependencies)".format(name) for name in self.table_names])
        self.status.set_text("Choose a table or export all visible tables." if self.table_names
                             else "No base tables are visible in this database.")

    def close(self):
        if not self.busy:
            self.form.close()

    def _closed(self):
        self.password.set_value("")
        _WINDOWS.discard(self)

    def run(self):
        _WINDOWS.add(self)
        self.form.center()
        self.form.show()
        return 0

    def _set_busy(self, busy):
        self.busy = busy
        for widget in self.controls:
            widget.set_enabled(not busy)

    def connection(self, require_schema):
        try:
            port = int(self.port.get_string_value())
            if not 1 <= port <= 65535:
                raise ValueError()
        except ValueError:
            self.status.set_text("Enter a port between 1 and 65535.")
            return None
        host = self.host.get_string_value().strip()
        user = self.user.get_string_value().strip()
        schema = self.schema.get_string_value().strip() if self.export else ""
        if not (host and user and (schema or not require_schema)):
            self.status.set_text("Enter the MySQL host and user" +
                                 (" and choose a database." if require_schema else "."))
            return None
        tls = self.security.get_selected_index() == 0
        if not tls and host.lower() not in ("localhost", "127.0.0.1", "::1"):
            self.status.set_text("Unencrypted connections are allowed only on loopback.")
            return None
        return {"host": host, "port": port, "user": user, "database": schema,
                "password": self.password.get_string_value(),
                "tls": tls, "caFile": self.ca_path if tls else ""}

    def choose_database(self):
        config = self.connection(False)
        if config is not None:
            self._start({"operation": "databases", "locale": self.locale,
                         "connection": config}, self._choose_from_list)

    def _choose_from_list(self, result):
        names = result.get("databases", [])
        if "error" in result:
            self._render(result)
            return
        if not names:
            self.status.set_text("No databases are visible to this account.")
            return
        form = mforms.Form(self.form, mforms.FormDialogFrame)
        form.set_title("Choose a database")
        form.set_size(360, 140)
        box = mforms.newBox(False)
        box.set_padding(12)
        box.set_spacing(8)
        options = mforms.newSelector()
        options.add_items(names)
        previous = self.schema.get_string_value()
        options.set_selected(names.index(previous) if previous in names else 0)
        box.add(options, False, True)
        row = mforms.newBox(True)
        row.set_spacing(6)
        accept, cancel = mforms.newButton(), mforms.newButton()
        accept.set_text("Choose")
        cancel.set_text("Cancel")
        row.add(accept, False, True)
        row.add(cancel, False, True)
        box.add(row, False, True)
        form.set_content(box)
        form.center()
        if form.run_modal(accept, cancel):
            self.schema.set_value(names[options.get_selected_index()])
        self.status.set_text("Ready")

    def operate(self, operation):
        if self.busy:
            return
        if (operation == "export") != self.export:
            return
        request = {"operation": operation, "locale": self.locale, "journal": self.journal}
        if operation != "validate":
            config = self.connection(self.export)
            if config is None:
                return
            request["connection"] = config
        if operation == "export":
            selection = self.tables.get_selected_index()
            if selection > 0:
                if self.table_scope != self._scope(config) or selection > len(self.table_names):
                    self.status.set_text("The connection changed. List tables again or choose all tables.")
                    return
                request["tables"] = [self.table_names[selection - 1]]
            request["mode"] = _MODES[self.mode.get_selected_index()]
            path = self._file_picker(True)
            if path is None:
                return
            if os.path.lexists(path):
                if mforms.Utilities.show_warning("Replace the existing file?", path,
                                                "Replace", "Cancel", "") != mforms.ResultOk:
                    return
                request["overwrite"] = True
        else:
            path = self.file.get_string_value()
            if not path.lower().endswith(".cbrf") or not os.path.isfile(path):
                self.status.set_text("Choose an existing .cbrf file.")
                return
        request["file"] = path
        if operation == "import":
            self._start(dict(request, operation="dry-run", preparing=True),
                        partial(self._confirm_import, request))
        else:
            self._start(request, self._render)

    def _start(self, request, finish):
        self._set_busy(True)
        self.status.set_text("Running " + request["operation"] + "...")
        def deliver(result):
            self._set_busy(False)
            finish(result)

        def work():
            try:
                result = _run_bridge(request)
            except Exception:
                result = {"error": "CBRF stopped. Verify the database before retrying an import."}
            mforms.Utilities.perform_from_main_thread(partial(deliver, result), False)

        threading.Thread(target=work, daemon=True).start()

    def _confirm_import(self, request, preview):
        self._render(preview)
        if preview.get("status") != "success" or not preview.get("sha"):
            return
        config = request["connection"]
        detail = "{} planned records into {}:{}/{} as {}.\n\n".format(
            preview["planned"], config["host"], config["port"], preview["database"], config["user"])
        detail += "Tables created during import can remain if row changes roll back."
        if mforms.Utilities.show_warning("Confirm CBRF import", detail, "Import", "Cancel", "") == mforms.ResultOk:
            self._start(dict(request, confirmed=True, sha=preview["sha"]), self._render)

    def _render(self, result):
        self.status.set_text(result.get("status", "CBRF error"))
        self.report.set_value("Workbench plugin: " + _VERSION + "\n" +
                              result.get("text", result.get("error", "")))


@ModuleInfo.plugin("cardboardrockets.cbrf.import_sql", caption="CBRF Import",
                   input=[wbinputs.currentSQLEditor()], pluginMenu="SQL/Utilities")
@ModuleInfo.export(grt.INT, grt.classes.db_query_Editor)
def import_for_editor(editor):
    return CbrfWindow(editor).run()


@ModuleInfo.plugin("cardboardrockets.cbrf.export_sql", caption="CBRF Export",
                   input=[wbinputs.currentSQLEditor()], pluginMenu="SQL/Utilities")
@ModuleInfo.export(grt.INT, grt.classes.db_query_Editor)
def export_for_editor(editor):
    return CbrfWindow(editor, export=True).run()


@ModuleInfo.plugin("cardboardrockets.cbrf.import", caption="CBRF Import (manual connection)",
                   pluginMenu="Utilities")
@ModuleInfo.export(grt.INT)
def open_import():
    return CbrfWindow().run()


@ModuleInfo.plugin("cardboardrockets.cbrf.export", caption="CBRF Export (manual connection)",
                   pluginMenu="Utilities")
@ModuleInfo.export(grt.INT)
def open_export():
    return CbrfWindow(export=True).run()
