"""Open both packaged CBRF windows using real Workbench mforms on isolated CI."""
import importlib.util
import os
from pathlib import Path
import traceback


def main():
    module_path = Path(os.environ["CBRF_NATIVE_MODULE"]).resolve(strict=True)
    spec = importlib.util.spec_from_file_location("cbrf_native_ci_plugin", str(module_path))
    plugin = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(plugin)
    assert plugin._run_bridge({"operation": "ping"}) == {"protocol": 1}
    importer = plugin.CbrfWindow(None, export=False)
    exporter = plugin.CbrfWindow(None, export=True)
    try:
        assert not hasattr(importer, "schema"), "Import must read database from the file"
        assert not importer.allow_triggers.get_active(), "Existing triggers are opt-in"
        assert exporter.version.get_selected_index() == 0, "Default export is CBRF 1.0"
        importer.form.show()
        exporter.form.show()
        exporter.version.set_selected(1)
        exporter._show_object_controls()
        assert exporter.version.get_selected_index() == 1, "The native selector supports CBRF 2.0"
    finally:
        exporter.form.close()
        importer.form.close()


result = Path(os.environ["CBRF_NATIVE_RESULT"])
try:
    main()
except Exception:
    result.write_text(traceback.format_exc(), encoding="utf-8")
    raise
else:
    result.write_text("CBRF native Workbench smoke passed\n", encoding="utf-8")
