const assert = require("node:assert/strict");
const { writeFile } = require("node:fs/promises");
const { join } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const process = require("node:process");
const vscode = require("vscode");

async function until(check, label) {
  for (let attempt = 0; attempt < 80; attempt++) {
    if (await check()) return;
    await delay(50);
  }
  assert.fail(label);
}

exports.run = async () => {
  const root = process.env.CBRF_HOST_TEST_DIR;
  assert.ok(root, "isolated host test directory");
  const path = join(root, "test.cbrf");
  await writeFile(
    path,
    'fixture_db\n%CBRF 1.0\n|fixture|\n|id\n---\n!"1"\n---\n',
  );
  const uri = vscode.Uri.file(path);
  const extension = vscode.extensions.getExtension("cardboard-rockets.cbrf");
  assert.ok(extension, "extension registered");
  await vscode.commands.executeCommand("vscode.open", uri);
  await until(
    () =>
      vscode.window.activeTextEditor?.document.uri.toString() ===
      uri.toString(),
    "default editor is a text editor",
  );
  const doc = vscode.window.activeTextEditor.document;
  assert.equal(doc.languageId, "cbrf");
  const testApi = await extension.activate();
  const completions = await vscode.commands.executeCommand(
    "vscode.executeCompletionItemProvider",
    uri,
    new vscode.Position(5, 1),
  );
  assert.ok(
    completions.items.some((entry) => entry.label === "DEFAULT"),
    "completion provider runs",
  );
  const edit = new vscode.WorkspaceEdit();
  edit.replace(
    uri,
    new vscode.Range(5, 0, 5, doc.lineAt(5).text.length),
    "!unterminated",
  );
  assert.equal(await vscode.workspace.applyEdit(edit), true);
  await until(
    () =>
      vscode.languages
        .getDiagnostics(uri)
        .some((entry) => entry.source === "CBRF"),
    "dirty-buffer diagnostics reach VS Code",
  );
  await vscode.commands.executeCommand("cbrf.openTools", uri);
  await until(
    () =>
      vscode.window.tabGroups.all
        .flatMap((group) => group.tabs)
        .some(
          (tab) =>
            tab.input instanceof vscode.TabInputCustom &&
            tab.input.viewType === "cbrf.tools",
        ),
    "the graphical importer opens as an optional custom editor",
  );
  assert.ok(
    vscode.window.tabGroups.all
      .flatMap((group) => group.tabs)
      .some(
        (tab) =>
          tab.input instanceof vscode.TabInputText &&
          tab.input.uri.toString() === uri.toString(),
      ),
    "the source text remains open alongside the graphical view",
  );
  await until(
    () => testApi.readyPanelCount() > 0,
    "webview JS started under the content security policy",
  );
  assert.equal(doc.isDirty, true);
  assert.equal(await doc.save(), true);
  const v2path = join(root, "format-v2.cbrf");
  await writeFile(
    v2path,
    "fixture_db\n%CBRF 2.0\nview@example\n|AS SELECT 1\n---\n",
  );
  const v2uri = vscode.Uri.file(v2path);
  const v2doc = await vscode.workspace.openTextDocument(v2uri);
  assert.equal(v2doc.languageId, "cbrf");
  const hover = await vscode.commands.executeCommand(
    "vscode.executeHoverProvider",
    v2uri,
    new vscode.Position(2, 2),
  );
  assert.ok(hover.length, "CBRF 2.0 object hover is registered");
  const v2completions = await vscode.commands.executeCommand(
    "vscode.executeCompletionItemProvider",
    v2uri,
    new vscode.Position(1, 0),
  );
  assert.ok(
    v2completions.items.some((entry) => entry.label === "%CBRF 2.0"),
    "CBRF 2.0 version completion is registered",
  );
  console.log(
    "CBRF extension-host smoke: language, completion, diagnostics and side-by-side custom editor passed",
  );
};
