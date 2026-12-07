import * as vscode from "vscode";

export function toolsPanelHtml(webview, media, nonce, tr, locale) {
  const resource = (file) =>
    webview.asWebviewUri(vscode.Uri.joinPath(media, file));
  const cancel = tr("Cancel", "Отмена");
  const back = tr("Back", "Назад");
  const pem = (
    field,
    title,
  ) => `<div class="pem"><span>${title}</span><div class="row"><span id="${field}" class="filename" aria-live="polite"></span>
    <button type="button" class="secondary" data-pem="${field}">${tr("Choose file", "Выбрать файл")}</button>
    <button type="button" class="secondary" data-clear="${field}">${tr("Clear", "Очистить")}</button></div></div>`;
  return `<!doctype html><html lang="${locale}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src ${webview.cspSource};">
    <link rel="stylesheet" href="${resource("panel.css")}"></head><body><main>
    <h1>CBRF</h1><p class="subtitle">${tr("Import and export data between a CBRF file and MySQL.", "Импорт и экспорт между файлом CBRF и MySQL.")}</p>
    <div id="views">
      <section id="main-view">
        <fieldset id="workspace">
          <div class="grid">
            <label>${tr("Connection profile", "Профиль подключения")}<select id="profile">
              <option value="">${tr("Select a profile", "Выбери профиль")}</option><option value="...">…</option>
            </select></label>
            <label>${tr("Database for export", "База для экспорта")}<select id="database" disabled><option value="">${tr("Select a database", "Выбери базу данных")}</option></select></label>
          </div>
          <p>${tr("Import uses the database named in the first line of the saved CBRF file.", "При импорте база берётся из первой строки сохранённого файла CBRF.")}</p>
          <form id="connect" hidden>
            <label>${tr("MySQL password (not saved)", "Пароль MySQL (не сохраняется)")}<input type="password" id="password" autocomplete="off" maxlength="4096"></label>
            <button type="submit">${tr("Connect", "Подключиться")}</button>
          </form>
          <div class="row toolbar" id="actions" hidden>
            <button data-action="export" disabled>${tr("Export", "Экспорт")}</button>
            <button data-action="import" disabled>${tr("Import", "Импорт")}</button>
            <details id="more"><summary aria-label="${tr("More actions", "Другие действия")}">…</summary>
              <div class="menu">
                <button data-action="validate">${tr("Validate file", "Проверить файл")}</button>
                <button data-action="dryRun" disabled>${tr("Preview import (dry run)", "Пробный импорт")}</button>
                <button data-action="saveReport">${tr("Save last report", "Сохранить последний отчёт")}</button>
              </div>
            </details>
          </div>
        </fieldset>
      </section>
      <section id="profiles-view" hidden>
        <h2 tabindex="-1">${tr("Connection profiles", "Профили подключений")}</h2>
        <fieldset id="manage"><div class="table-wrap">
          <table><thead><tr><th scope="col">${tr("Profile", "Профиль")}</th><th scope="col">${tr("Server", "Сервер")}</th><th scope="col">${tr("User", "Пользователь")}</th></tr></thead><tbody id="profiles"></tbody></table>
        </div><p id="empty" class="subtitle" hidden>${tr("No profiles yet.", "Профилей пока нет.")}</p>
        <div class="row toolbar"><button id="create">${tr("Create", "Создать")}</button>
          <button id="edit" class="secondary" disabled>${tr("Edit", "Изменить")}</button>
          <button id="remove" class="secondary" disabled>${tr("Delete", "Удалить")}</button>
          <button id="profiles-back" class="secondary">${back}</button></div>
        </fieldset>
      </section>
      <section id="editor-view" hidden>
        <h2 id="editor-title" tabindex="-1" data-create="${tr("Create profile", "Создать профиль")}" data-edit="${tr("Edit profile", "Изменить профиль")}"></h2>
        <form id="profile-form"><fieldset id="edit-fields">
          <div class="grid">
            <label>${tr("Profile name", "Имя профиля")}<input name="name" maxlength="120" required></label>
            <label>${tr("MySQL host", "Адрес MySQL")}<input name="host" maxlength="253" required></label>
            <label>${tr("Port", "Порт")}<input name="port" type="number" min="1" max="65535" required></label>
            <label>${tr("MySQL user", "Пользователь MySQL")}<input name="user" maxlength="128" required></label>
            <label>${tr("Test database", "База для проверки")}<input name="database" maxlength="64" required></label>
            <label>${tr("MySQL password (not saved)", "Пароль MySQL (не сохраняется)")}<input name="password" type="password" maxlength="4096" autocomplete="off"></label>
          </div>
          <label class="mode">${tr("Connection security", "Защита подключения")}<select name="mode">
            <option value="tls">${tr("Verified TLS (recommended)", "TLS с проверкой (рекомендуется)")}</option>
            <option value="local-plaintext">${tr("Local plaintext only", "Без TLS только локально")}</option>
          </select></label>
          <div id="tls-fields">
            <label>${tr("Certificate hostname (blank = host)", "Имя сервера в сертификате (пусто = адрес)")}<input name="serverName" maxlength="253"></label>
            ${pem("caFile", tr("Custom CA certificate", "Сертификат центра (CA)"))}
            ${pem("certFile", tr("Client certificate (optional mTLS)", "Сертификат клиента (mTLS)"))}
            ${pem("keyFile", tr("Client private key", "Приватный ключ клиента"))}
          </div>
          <div class="row toolbar"><button type="submit">${tr("Verify and save", "Проверить и сохранить")}</button>
            <button type="button" id="edit-back" class="secondary">${cancel}</button></div>
        </fieldset></form>
      </section>
    </div>
    <section id="prompt" hidden aria-labelledby="prompt-title"><h2 id="prompt-title" tabindex="-1"></h2>
      <p id="prompt-detail" class="subtitle"></p><form id="prompt-form">
        <div id="choices"></div>
        <div class="row toolbar"><button type="submit" id="accept" data-continue="${tr("Continue", "Продолжить")}"></button>
          <button type="button" id="dismiss" class="secondary">${cancel}</button></div>
      </form>
    </section>
    <p id="notice" role="status" hidden></p>
    <button id="cancel" hidden>${cancel}</button><p id="status" role="status"></p>
    <pre id="report" hidden></pre></main><script nonce="${nonce}" src="${resource("panel.js")}"></script></body></html>`;
}
