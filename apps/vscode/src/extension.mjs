import * as vscode from "vscode";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { clearTimeout, setTimeout } from "node:timers";
import { TextEncoder } from "node:util";
import {
  FileOperationJournal,
  MySQLExportSession,
  ProfileStore,
  connectionFromProfile,
  formatOperationReport,
  runOperation,
  validateDocument,
  writeOperationLog,
} from "@cbrf-local/core";
import { exportScope, importPolicy } from "./v2-flow.mjs";
import { resolveToolsPanel } from "./tools-panel.mjs";
import { formatDiagnostic } from "@cbrf-local/i18n";

const kinds = new Set([
  "validate",
  "dryRun",
  "import",
  "export",
  "profiles",
  "saveReport",
]);
const encoder = new TextEncoder();
const tr = (en, ru) =>
  vscode.env.language.toLowerCase().startsWith("ru") ? ru : en;
const locale = () => tr("en", "ru");
const fileFilter = { CBRF: ["cbrf"] };
const input = (title, value, password = false) =>
  vscode.window.showInputBox({
    title,
    ...(value === undefined ? {} : { value }),
    password,
    ignoreFocusOut: true,
  });
const selectOne = (title, values) =>
  vscode.window.showQuickPick(values, { title, ignoreFocusOut: true });
const uriOf = (value) => (value instanceof vscode.Uri ? value : undefined);
const canRead = (uri) => uri?.scheme === "file" && /\.cbrf$/i.test(uri.fsPath);
const silentError = (error) =>
  error?.diagnostic?.code
    ? formatDiagnostic(error.diagnostic.code, locale())
    : tr(
        "CBRF could not complete this operation.",
        "CBRF не удалось завершить операцию.",
      );

async function hashFile(path, signal) {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(path, { signal }))
    digest.update(chunk);
  return digest.digest("hex");
}

export function activate(context) {
  let lastReport;
  let active;
  const readyPanels = new Set();
  const output = vscode.window.createOutputChannel("CBRF");
  const diagnostics = vscode.languages.createDiagnosticCollection("cbrf");
  const profiles = new ProfileStore(
    vscode.Uri.joinPath(context.globalStorageUri, "profiles.json").fsPath,
  );
  const journal = new FileOperationJournal(
    vscode.Uri.joinPath(context.globalStorageUri, "operations").fsPath,
  );
  context.subscriptions.push(output, diagnostics);

  function trusted() {
    if (vscode.workspace.isTrusted) return true;
    void vscode.window.showWarningMessage(
      tr(
        "Trust this workspace before connecting CBRF to MySQL.",
        "Чтобы подключить CBRF к MySQL, сначала доверься рабочей области.",
      ),
    );
    return false;
  }

  function showReport(report, send) {
    lastReport = report;
    const text = formatOperationReport(report, locale());
    output.appendLine(text);
    if (!send) output.show(true);
    send?.({
      type: "report",
      text: text.slice(0, 100000),
      status: report.status,
    });
    if (
      !send &&
      report.status !== "success" &&
      report.status !== "needs-server"
    ) {
      const first = report.diagnostics[0];
      if (first)
        void vscode.window.showWarningMessage(
          formatDiagnostic(first.code, locale()),
        );
    }
  }

  async function connected(forExport = true) {
    if (!trusted()) return undefined;
    const saved = await profiles.list();
    if (!saved.length) {
      void vscode.window.showInformationMessage(
        tr(
          "Create a CBRF connection profile first.",
          "Сначала создай профиль подключения CBRF.",
        ),
      );
      await manageProfiles();
      return undefined;
    }
    const selected = await selectOne(
      tr("CBRF connection profile", "Профиль подключения CBRF"),
      saved.map((profile) => ({
        label: profile.name,
        description: `${profile.host}:${profile.port}`,
        profile,
      })),
    );
    if (!selected) return undefined;
    const database = forExport
      ? await input(tr("Existing MySQL database", "Существующая база MySQL"))
      : "information_schema";
    if (!database) return undefined;
    const password = await input(
      tr("MySQL password (not saved)", "Пароль MySQL (не сохраняется)"),
      undefined,
      true,
    );
    if (password === undefined) return undefined;
    return {
      config: await connectionFromProfile(selected.profile, {
        database,
        password,
      }),
      name: selected.profile.name,
    };
  }

  async function choosePem(title, existing) {
    const choices = [
      {
        label: tr("Choose a local file", "Выбрать локальный файл"),
        mode: "choose",
      },
      { label: tr("None", "Не указывать"), mode: "none" },
    ];
    if (existing)
      choices.unshift({
        label: tr("Keep current file", "Оставить текущий файл"),
        mode: "keep",
      });
    const answer = await selectOne(title, choices);
    if (!answer) return null;
    if (answer.mode === "none") return undefined;
    if (answer.mode === "keep") return existing;
    const files = await vscode.window.showOpenDialog({
      canSelectMany: false,
      openLabel: title,
    });
    return files?.[0]?.scheme === "file" ? files[0].fsPath : null;
  }

  async function editProfile(existing) {
    const name = await input(tr("Profile name", "Имя профиля"), existing?.name);
    if (!name) return;
    const host = await input(
      tr("MySQL host", "Адрес MySQL"),
      existing?.host ?? "localhost",
    );
    if (!host) return;
    const portText = await input(
      tr("MySQL port", "Порт MySQL"),
      String(existing?.port ?? 3306),
    );
    if (!portText) return;
    const user = await input(
      tr("MySQL user", "Пользователь MySQL"),
      existing?.user,
    );
    if (!user) return;
    const transportChoice = await selectOne(
      tr("Connection security", "Защита подключения"),
      [
        {
          label: tr(
            "Verified TLS (recommended)",
            "TLS с проверкой (рекомендуется)",
          ),
          mode: "tls",
        },
        {
          label: tr("Local plaintext only", "Без TLS только локально"),
          mode: "local-plaintext",
        },
      ],
    );
    if (!transportChoice) return;
    const transport = { mode: transportChoice.mode };
    if (transport.mode === "tls") {
      const serverName = await input(
        tr(
          "Certificate hostname (blank = host)",
          "Имя сервера в сертификате (пусто = адрес)",
        ),
        existing?.transport?.serverName ?? "",
      );
      if (serverName === undefined) return;
      const caFile = await choosePem(
        tr("Custom CA certificate", "Сертификат центра (CA)"),
        existing?.transport?.caFile,
      );
      if (caFile === null) return;
      const certFile = await choosePem(
        tr("Client certificate (optional mTLS)", "Сертификат клиента (mTLS)"),
        existing?.transport?.certFile,
      );
      if (certFile === null) return;
      const keyFile = certFile
        ? await choosePem(
            tr("Client private key", "Приватный ключ клиента"),
            existing?.transport?.keyFile,
          )
        : undefined;
      if (keyFile === null) return;
      Object.assign(transport, {
        ...(serverName ? { serverName } : {}),
        ...(caFile ? { caFile } : {}),
        ...(certFile ? { certFile } : {}),
        ...(keyFile ? { keyFile } : {}),
      });
    }
    const database = await input(
      tr("Database used to test this profile", "База для проверки профиля"),
    );
    if (!database) return;
    const password = await input(
      tr("MySQL password (not saved)", "Пароль MySQL (не сохраняется)"),
      undefined,
      true,
    );
    if (password === undefined) return;
    const draft = { name, host, port: Number(portText), user, transport };
    if (existing)
      await profiles.update(existing.id, draft, { database, password });
    else await profiles.create(draft, { database, password });
    void vscode.window.showInformationMessage(
      tr(
        "CBRF profile verified and saved.",
        "Профиль CBRF проверен и сохранён.",
      ),
    );
  }

  async function manageProfiles() {
    if (!trusted()) return;
    const saved = await profiles.list();
    const item = await selectOne(
      tr("CBRF connection profiles", "Профили подключений CBRF"),
      [
        { label: tr("Create a profile", "Создать профиль") },
        ...saved.map((profile) => ({
          label: profile.name,
          description: profile.host,
          profile,
        })),
      ],
    );
    if (!item) return;
    if (!item.profile) return editProfile();
    const action = await selectOne(item.profile.name, [
      { label: tr("Edit", "Изменить"), key: "edit" },
      { label: tr("Remove", "Удалить"), key: "remove" },
    ]);
    if (action?.key === "edit") await editProfile(item.profile);
    if (action?.key === "remove") {
      const button = tr("Remove profile", "Удалить профиль");
      const choice = await vscode.window.showWarningMessage(
        tr(
          `Remove “${item.profile.name}”? No database will change.`,
          `Удалить «${item.profile.name}»? База не изменится.`,
        ),
        { modal: true },
        button,
      );
      if (choice === button) await profiles.remove(item.profile.id);
    }
  }

  async function savedFile(uri, doc, send) {
    const warn = (text) =>
      send
        ? send({ type: "notice", text })
        : void vscode.window.showWarningMessage(text);
    if (!canRead(uri)) {
      warn(
        tr(
          "Open a local .cbrf file first.",
          "Сначала открой локальный файл .cbrf.",
        ),
      );
      return false;
    }
    if (
      (
        doc ??
        vscode.workspace.textDocuments.find(
          (item) => item.uri.toString() === uri.toString(),
        )
      )?.isDirty
    ) {
      warn(
        tr(
          "Save the .cbrf file before using it with MySQL.",
          "Сохрани файл .cbrf перед операцией с MySQL.",
        ),
      );
      return false;
    }
    return true;
  }

  async function withOperation(title, send, fn) {
    if (active) {
      const text = tr(
        "Another CBRF operation is still running.",
        "Другая операция CBRF ещё выполняется.",
      );
      if (send) send({ type: "notice", text });
      else void vscode.window.showInformationMessage(text);
      return;
    }
    const controller = new AbortController();
    const current = { controller, canCancel: true };
    active = current;
    send?.({ type: "busy", canCancel: true });
    const perform = (notify) =>
      fn({
        signal: controller.signal,
        journal,
        onProgress: (item) => {
          current.canCancel = item.canCancel;
          const text = `${item.phase} · ${item.processed}`;
          notify(text, item.canCancel);
        },
      });
    try {
      if (send)
        return await perform((text, canCancel) =>
          send({ type: "progress", text, canCancel }),
        );
      return await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title,
          cancellable: true,
        },
        async (progress, token) => {
          const cancellation = token.onCancellationRequested(() => {
            if (current.canCancel) controller.abort();
          });
          try {
            return await perform((message) => progress.report({ message }));
          } finally {
            cancellation.dispose();
          }
        },
      );
    } finally {
      active = undefined;
      send?.({ type: "idle" });
    }
  }

  async function validate(uri, doc, send) {
    if (!canRead(uri)) return savedFile(uri, doc, send);
    if (doc?.isDirty) {
      await updateDiagnostics(doc);
      const note = tr(
        "Checked the unsaved editor buffer. Save to generate a report.",
        "Проверен несохранённый текст. Для отчёта сохрани файл.",
      );
      send?.({ type: "report", text: note, status: "buffer" });
      if (!send) void vscode.window.showInformationMessage(note);
      return;
    }
    return withOperation("CBRF Validate", send, async (opts) => {
      showReport(
        await runOperation({ operation: "validate", file: uri.fsPath }, opts),
        send,
      );
    });
  }

  async function importAction(uri, doc, send, execute, panelUi) {
    if (!trusted() || !(await savedFile(uri, doc, send))) return;
    const target = panelUi?.target ?? (await connected(false));
    if (!target) return;
    return withOperation("CBRF MySQL", send, async (opts) => {
      const file = uri.fsPath;
      const expectedSourceSha256 = execute
        ? await hashFile(file, opts.signal)
        : undefined;
      const request = {
        file,
        connection: target.config,
        databaseFromFile: true,
      };
      let review = await runOperation(
        { ...request, operation: "dry-run" },
        opts,
      );
      showReport(review, send);
      let sqlObjectPolicy;
      if (review.version === "2.0" && !opts.signal.aborted) {
        sqlObjectPolicy = await importPolicy({
          choose: panelUi?.pick ?? selectOne,
          signal: opts.signal,
          tr,
        });
        if (!sqlObjectPolicy || opts.signal.aborted) return;
        if (Object.keys(sqlObjectPolicy).length) {
          review = await runOperation(
            { ...request, operation: "dry-run", sqlObjectPolicy },
            opts,
          );
          showReport(review, send);
        }
      }
      if (!execute || review.status !== "success" || opts.signal.aborted)
        return;
      if (expectedSourceSha256 !== (await hashFile(file, opts.signal))) {
        const note = tr(
          "The file changed during preview. Start the import again.",
          "Файл изменился во время проверки. Запусти импорт заново.",
        );
        send?.({ type: "report", text: note, status: "failed" });
        if (!send) void vscode.window.showWarningMessage(note);
        return;
      }
      const title = tr("Import into MySQL", "Импортировать в MySQL");
      const pendingObjects = review.plannedObjects?.filter(
        ({ status }) => status === "missing",
      ).length;
      const question =
        review.version === "2.0"
          ? tr(
              `Import ${review.counts.planned} planned records and create ${pendingObjects ?? 0} SQL objects in ${target.name} / ${review.database}?`,
              `Импортировать ${review.counts.planned} записей и создать SQL-объекты (${pendingObjects ?? 0}) в ${target.name} / ${review.database}?`,
            )
          : tr(
              `Import ${review.counts.planned} planned records into ${target.name} / ${review.database}?`,
              `Импортировать ${review.counts.planned} записей в ${target.name} / ${review.database}?`,
            );
      const detail =
        review.version === "2.0"
          ? tr(
              "Import only trusted SQL definitions. Created tables and SQL objects can remain after an error. If trigger creation fails after commit, the imported rows remain.",
              "Импортируй SQL-определения только из доверенного источника. Таблицы и SQL-объекты могут остаться после ошибки. Если создание триггеров не удалось после фиксации, импортированные строки останутся.",
            )
          : tr(
              "Newly created tables can remain if row changes are rolled back.",
              "После отката изменений строк созданные таблицы могут остаться.",
            );
      const answer = panelUi
        ? (await panelUi.confirm(question, title, detail, opts.signal))
          ? title
          : undefined
        : await vscode.window.showWarningMessage(
            question,
            { modal: true, detail },
            title,
          );
      if (
        answer !== title ||
        opts.signal.aborted ||
        !(await savedFile(uri, doc, send))
      )
        return;
      showReport(
        await runOperation(
          {
            operation: "import",
            file,
            connection: target.config,
            databaseFromFile: true,
            confirmed: true,
            expectedSourceSha256,
            ...(sqlObjectPolicy && { sqlObjectPolicy }),
          },
          opts,
        ),
        send,
      );
    });
  }

  async function confirmFile(uri, panelUi) {
    try {
      await stat(uri.fsPath);
    } catch (error) {
      if (error.code === "ENOENT") return false;
      throw error;
    }
    const replace = tr("Replace file", "Заменить файл");
    const question = tr(
      "Replace the existing destination file?",
      "Заменить существующий файл?",
    );
    if (panelUi)
      return (await panelUi.confirm(question, replace)) ? true : null;
    const result = await vscode.window.showWarningMessage(
      question,
      { modal: true },
      replace,
    );
    return result === replace ? true : null;
  }

  async function exportAction(send, panelUi) {
    if (!trusted()) return;
    const target = panelUi?.target ?? (await connected());
    if (!target) return;
    const pick = panelUi?.pick ?? selectOne;
    const version = await pick(tr("CBRF file format", "Формат файла CBRF"), [
      { label: tr("CBRF 1.0 (default)", "CBRF 1.0 (по умолчанию)"), id: "1.0" },
      {
        label: "CBRF 2.0",
        description: tr(
          "Supports SQL objects and table data",
          "Поддерживает SQL-объекты и данные таблиц",
        ),
        id: "2.0",
      },
    ]);
    if (!version) return;
    const mode = await pick(tr("Export mode", "Режим экспорта"), [
      { label: tr("Structure and data", "Структура и данные"), id: "both" },
      { label: tr("Structure only", "Только структура"), id: "structure" },
      { label: tr("Data only", "Только данные"), id: "data" },
    ]);
    if (!mode) return;
    const scope = await exportScope({
      version: version.id,
      mode: mode.id,
      choose: pick,
      inventory: () => MySQLExportSession.connect(target.config),
      pickMany:
        panelUi?.pickMany ??
        (async (title, names, returnIndexes) => {
          const picked = await vscode.window.showQuickPick(
            names.map((label, index) => ({ label, index })),
            { canPickMany: true, title, ignoreFocusOut: true },
          );
          return picked?.map(({ label, index }) =>
            returnIndexes ? index : label,
          );
        }),
      tr,
    });
    if (!scope) return;
    const uri = await vscode.window.showSaveDialog({
      filters: fileFilter,
      title: tr("Save CBRF export", "Сохранить экспорт CBRF"),
    });
    if (!canRead(uri)) return;
    const overwrite = await confirmFile(uri, panelUi);
    if (overwrite === null || panelUi?.isClosed()) return;
    return withOperation("CBRF Export", send, async (opts) => {
      const request = {
        operation: "export",
        file: uri.fsPath,
        connection: target.config,
        export: { mode: mode.id, version: version.id, overwrite, ...scope },
      };
      let report = await runOperation(request, opts);
      if (report.status === "needs-dependency-choice" && !opts.signal.aborted) {
        const choice = await pick(
          tr("Dependencies are not selected", "Зависимости не выбраны"),
          [
            {
              label: tr("Include dependencies", "Добавить зависимости"),
              description: report.missingDependencies.join(", "),
              value: "include",
            },
            {
              label: tr("Continue without them", "Продолжить без них"),
              value: "exclude",
            },
          ],
          opts.signal,
        );
        if (!choice || opts.signal.aborted) return showReport(report, send);
        report = await runOperation(
          {
            ...request,
            export: { ...request.export, dependencyPolicy: choice.value },
          },
          opts,
        );
      }
      showReport(report, send);
    });
  }

  async function saveReport(panelUi) {
    const report = lastReport;
    if (!report) {
      if (panelUi)
        return panelUi.notice(
          tr("No CBRF report yet.", "Отчётов CBRF пока нет."),
        );
      void vscode.window.showInformationMessage(
        tr("No CBRF report yet.", "Отчётов CBRF пока нет."),
      );
      return;
    }
    const uri = await vscode.window.showSaveDialog({
      filters: { Log: ["log"] },
    });
    if (uri?.scheme !== "file") return;
    const overwrite = await confirmFile(uri, panelUi);
    if (overwrite !== null && !panelUi?.isClosed())
      await writeOperationLog(uri.fsPath, report, {
        locale: locale(),
        overwrite,
      });
  }

  async function dispatch(action, uri, doc, send, panelUi) {
    try {
      if (action === "validate") await validate(uri, doc, send);
      else if (action === "dryRun" || action === "import")
        await importAction(uri, doc, send, action === "import", panelUi);
      else if (action === "export") await exportAction(send, panelUi);
      else if (action === "profiles") await manageProfiles();
      else if (action === "saveReport") await saveReport(panelUi);
    } catch (error) {
      const message = silentError(error);
      send?.({ type: "report", text: message, status: "failed" });
      if (!panelUi) void vscode.window.showErrorMessage(message);
    }
  }

  context.subscriptions.push(
    vscode.commands.registerCommand("cbrf.openTools", async (value) => {
      const uri = uriOf(value) ?? vscode.window.activeTextEditor?.document.uri;
      if (canRead(uri))
        await vscode.commands.executeCommand(
          "vscode.openWith",
          uri,
          "cbrf.tools",
          vscode.ViewColumn.Beside,
        );
    }),
  );
  for (const command of kinds) {
    context.subscriptions.push(
      vscode.commands.registerCommand(`cbrf.${command}`, (value) => {
        const doc = vscode.window.activeTextEditor?.document;
        const uri = uriOf(value) ?? doc?.uri;
        return dispatch(
          command,
          uri,
          doc?.uri.toString() === uri?.toString() ? doc : undefined,
        );
      }),
    );
  }

  const provider = {
    resolveCustomTextEditor(document, panel) {
      resolveToolsPanel({
        panel,
        media: vscode.Uri.joinPath(context.extensionUri, "media"),
        profiles,
        tr,
        locale,
        silentError,
        ready: () => readyPanels.add(panel),
        dispose: () => {
          readyPanels.delete(panel);
          if (active?.owner === panel && active.canCancel)
            active.controller.abort();
        },
        cancel: () => {
          if (active?.owner === panel && active.canCancel)
            active.controller.abort();
        },
        run: (action, send, ui) =>
          dispatch(
            action,
            document.uri,
            document,
            (payload) => {
              if (payload.type === "busy" && active) active.owner = panel;
              send(payload);
            },
            ui,
          ),
      });
    },
  };
  context.subscriptions.push(
    vscode.window.registerCustomEditorProvider("cbrf.tools", provider, {
      supportsMultipleEditorsPerDocument: true,
      webviewOptions: { retainContextWhenHidden: true },
    }),
  );

  const pending = new Map();
  async function updateDiagnostics(doc) {
    const key = doc.uri.toString();
    if (doc.languageId !== "cbrf") return;
    const old = pending.get(key);
    old?.abort();
    const controller = new AbortController();
    pending.set(key, controller);
    const version = doc.version;
    try {
      if (doc.offsetAt(doc.lineAt(doc.lineCount - 1).range.end) > 2_000_000) {
        diagnostics.delete(doc.uri);
        return;
      }
      const source = doc.getText();
      if (!source.isWellFormed()) {
        const marker = new vscode.Diagnostic(
          new vscode.Range(0, 0, 0, 0),
          formatDiagnostic("INVALID_ENCODING", locale()),
          vscode.DiagnosticSeverity.Error,
        );
        marker.source = "CBRF";
        marker.code = "INVALID_ENCODING";
        diagnostics.set(doc.uri, [marker]);
        return;
      }
      async function* bytes() {
        yield encoder.encode(source);
      }
      const result = await validateDocument(bytes(), {
        signal: controller.signal,
      });
      if (controller.signal.aborted || doc.version !== version) return;
      diagnostics.set(
        doc.uri,
        result.diagnostics.map(({ code, span, sqlObject }) => {
          const line = Math.max(
            0,
            Math.min(doc.lineCount - 1, span.start.line - 1),
          );
          const text = doc.lineAt(line).text;
          const column = Array.from(text)
            .slice(0, Math.max(0, span.start.column - 1))
            .join("").length;
          const lineRange = new vscode.Range(
            line,
            column,
            line,
            Math.min(text.length, column + 1),
          );
          const item = new vscode.Diagnostic(
            lineRange,
            formatDiagnostic(code, locale()) +
              (sqlObject?.kind && sqlObject?.name
                ? " (" +
                  sqlObject.kind +
                  ": " +
                  sqlObject.name.replace(/[\p{Cc}\p{Cf}]/gu, "") +
                  ")"
                : ""),
            vscode.DiagnosticSeverity.Error,
          );
          item.code = code;
          item.source = "CBRF";
          return item;
        }),
      );
    } catch {
      if (!controller.signal.aborted && doc.version === version)
        diagnostics.delete(doc.uri);
    } finally {
      if (pending.get(key) === controller) pending.delete(key);
    }
  }

  const timers = new Map();
  const schedule = (doc) => {
    if (doc.languageId !== "cbrf") return;
    const key = doc.uri.toString();
    clearTimeout(timers.get(key));
    timers.set(
      key,
      setTimeout(() => {
        timers.delete(key);
        void updateDiagnostics(doc);
      }, 250),
    );
  };
  context.subscriptions.push(
    vscode.workspace.onDidOpenTextDocument(schedule),
    vscode.workspace.onDidChangeTextDocument(({ document }) =>
      schedule(document),
    ),
    vscode.workspace.onDidCloseTextDocument((doc) => {
      const key = doc.uri.toString();
      clearTimeout(timers.get(key));
      timers.delete(key);
      pending.get(key)?.abort();
      diagnostics.delete(doc.uri);
    }),
    vscode.languages.registerHoverProvider("cbrf", {
      provideHover(doc, position) {
        const line = doc.lineAt(position).text;
        if (/^%CBRF\s+2\.0\s*$/.test(line))
          return new vscode.Hover(
            tr(
              "CBRF 2.0 adds views, triggers, procedures and functions. The first line is still the target database.",
              "CBRF 2.0 добавляет представления, триггеры, процедуры и функции. Первая строка по-прежнему задаёт целевую базу.",
            ),
          );
        if (/^(?:view|trigger|procedure|function)@/.test(line))
          return new vscode.Hover(
            tr(
              "A CBRF 2.0 SQL block. Prefix each SQL line with |, omit CREATE and DELIMITER, and close the block with ---. Import only from trusted sources.",
              "SQL-блок CBRF 2.0. Начинай каждую строку SQL с |, не повторяй CREATE и DELIMITER, завершай блок строкой ---. Импортируй только из доверенных источников.",
            ),
          );
        return undefined;
      },
    }),
    vscode.languages.registerCompletionItemProvider(
      "cbrf",
      {
        provideCompletionItems(doc, position) {
          const line = doc.lineAt(position).text.slice(0, position.character);
          if (line.trimStart().startsWith("!"))
            return ["NULL", "DEFAULT"].map(
              (item) =>
                new vscode.CompletionItem(
                  item,
                  vscode.CompletionItemKind.Keyword,
                ),
            );
          if (line.trimStart().startsWith("|"))
            return [
              "PRIMARY KEY",
              "FOREIGN KEY",
              "CHECK",
              "DEFAULT",
              "ENGINE",
              "AUTO_INCREMENT",
            ].map(
              (item) =>
                new vscode.CompletionItem(
                  item,
                  vscode.CompletionItemKind.Keyword,
                ),
            );
          return ["%CBRF 1.0", "%CBRF 2.0", "---"].map(
            (item) =>
              new vscode.CompletionItem(
                item,
                vscode.CompletionItemKind.Keyword,
              ),
          );
        },
      },
      "!",
      "|",
      "%",
    ),
    {
      dispose() {
        if (active?.canCancel) active.controller.abort();
        for (const timer of timers.values()) clearTimeout(timer);
        for (const controller of pending.values()) controller.abort();
      },
    },
  );
  for (const doc of vscode.workspace.textDocuments) schedule(doc);
  void journal
    .interrupted()
    .then((entries) => {
      if (entries.length)
        output.appendLine(
          tr(
            `Interrupted CBRF operations: ${entries.map((item) => item.status).join(", ")}. Nothing was retried.`,
            `Прерванные операции CBRF: ${entries.map((item) => item.status).join(", ")}. Автоматического повтора не было.`,
          ),
        );
    })
    .catch(() => {});
  if (context.extensionMode === vscode.ExtensionMode.Test)
    return { readyPanelCount: () => readyPanels.size };
}
