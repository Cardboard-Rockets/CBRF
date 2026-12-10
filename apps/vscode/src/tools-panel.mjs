import * as vscode from "vscode";
import { randomBytes } from "node:crypto";
import { basename } from "node:path";
import { connectionFromProfile, MySQLAdapter } from "@cbrf-local/core";
import { toolsPanelHtml } from "./tools-panel-html.mjs";

const actions = new Set([
  "validate",
  "dryRun",
  "import",
  "export",
  "saveReport",
]);
const dbActions = new Set(["dryRun", "import", "export"]);
const pemFields = ["caFile", "certFile", "keyFile"];
const string = (value, limit) =>
  typeof value === "string" && value.length <= limit;

export function resolveToolsPanel({
  panel,
  media,
  profiles,
  tr,
  locale,
  silentError,
  ready,
  dispose,
  cancel,
  run,
}) {
  const { webview } = panel;
  webview.options = { enableScripts: true, localResourceRoots: [media] };
  let closed = false;
  let locked = false;
  let connected;
  let editor;
  let pending;
  let requestId = 0;
  let loading;
  const send = (payload) => {
    if (!closed) void webview.postMessage(payload);
  };
  const notice = (text) => send({ type: "notice", text });
  const profileList = async (changed) => {
    const saved = await profiles.list();
    send({
      type: "profiles",
      profiles: saved.map(({ id, name, host, port, user }) => ({
        id,
        name,
        host,
        port,
        user,
      })),
      changed,
    });
  };
  const trusted = () => {
    if (vscode.workspace.isTrusted) return true;
    notice(
      tr(
        "Trust this workspace before connecting CBRF to MySQL.",
        "Чтобы подключить CBRF к MySQL, сначала доверься рабочей области.",
      ),
    );
    return false;
  };
  const known = async (id) => (await profiles.list()).find((p) => p.id === id);
  const clearConnection = () => {
    connected = undefined;
    send({ type: "databases", names: [], connected: false });
  };
  function ask(data, signal) {
    if (closed || signal?.aborted) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      const id = ++requestId;
      const abort = () => finish(undefined);
      const finish = (answer) => {
        signal?.removeEventListener("abort", abort);
        pending = undefined;
        send({ type: "dismiss", id });
        resolve(answer);
      };
      pending = { id, finish };
      signal?.addEventListener("abort", abort, { once: true });
      send({ type: "prompt", id, ...data });
    });
  }
  const ui = {
    notice,
    isClosed: () => closed,
    async pick(title, choices, signal) {
      const answer = await ask(
        {
          mode: "one",
          title,
          choices: choices.map(({ label, description }) => ({
            label,
            description,
          })),
        },
        signal,
      );
      return Number.isInteger(answer) ? choices[answer] : undefined;
    },
    async pickMany(title, choices, returnIndexes = false) {
      const answer = await ask({
        mode: "many",
        title,
        choices: choices.map((label) => ({ label })),
      });
      if (
        Array.isArray(answer) &&
        answer.length <= choices.length &&
        answer.every((i) => Number.isInteger(i) && i >= 0 && i < choices.length)
      )
        return [...new Set(answer)].map((i) =>
          returnIndexes ? i : choices[i],
        );
      return undefined;
    },
    async confirm(title, accept, detail, signal) {
      return (
        (await ask({ mode: "confirm", title, accept, detail }, signal)) === true
      );
    },
  };
  const fileLabel = (field) =>
    editor.files[field] ? basename(editor.files[field]) : "";
  async function handle(message) {
    const { action, id } = message;
    if (action === "ready") {
      ready();
      await profileList();
    } else if (action === "disconnect") {
      clearConnection();
    } else if (action === "connect") {
      clearConnection();
      const profile = await known(id);
      if (!profile || !string(message.password, 4096) || closed) return;
      const controller = new AbortController();
      loading = controller;
      try {
        const credentials = {
          database: "information_schema",
          password: message.password,
          signal: controller.signal,
        };
        const config = await connectionFromProfile(profile, credentials);
        const adapter = await MySQLAdapter.connect(config, controller.signal);
        try {
          const names = await adapter.listDatabases(controller.signal);
          if (!closed) {
            connected = {
              profile,
              password: message.password,
              names: new Set(names),
            };
            send({ type: "databases", names, connected: true });
          }
        } finally {
          await adapter.close();
        }
      } finally {
        loading = undefined;
      }
    } else if (action === "edit") {
      const existing = id === "" ? undefined : await known(id);
      if (id !== "" && !existing) return;
      const { serverName, caFile, certFile, keyFile } =
        existing?.transport ?? {};
      editor = { id: existing?.id, files: { caFile, certFile, keyFile } };
      send({
        type: "edit",
        fields: {
          name: existing?.name ?? "",
          host: existing?.host ?? "localhost",
          port: existing?.port ?? 3306,
          user: existing?.user ?? "",
          mode: existing?.transport.mode ?? "tls",
          serverName: serverName ?? "",
        },
        editing: Boolean(existing),
        files: Object.fromEntries(
          pemFields.map((field) => [field, fileLabel(field)]),
        ),
      });
    } else if (
      (action === "choosePem" || action === "clearPem") &&
      editor &&
      pemFields.includes(message.field)
    ) {
      const { field } = message;
      if (action === "clearPem") editor.files[field] = undefined;
      else {
        const result = await vscode.window.showOpenDialog({
          canSelectMany: false,
          filters: { PEM: ["pem", "crt", "cer", "key"] },
        });
        if (!closed && result?.[0]?.scheme === "file")
          editor.files[field] = result[0].fsPath;
      }
      send({ type: "pem", field, label: fileLabel(field) });
    } else if (action === "saveProfile" && editor) {
      const { name, host, port, user, mode, serverName, password, database } =
        message;
      if (
        !string(name, 120) ||
        !string(host, 253) ||
        !string(user, 128) ||
        !string(serverName, 253) ||
        !string(password, 4096) ||
        !string(database, 64) ||
        !Number.isInteger(port) ||
        !["tls", "local-plaintext"].includes(mode)
      )
        return;
      const transport =
        mode === "tls"
          ? {
              mode,
              ...(serverName.trim() ? { serverName: serverName.trim() } : {}),
              ...Object.fromEntries(
                pemFields
                  .filter((field) => editor.files[field])
                  .map((field) => [field, editor.files[field]]),
              ),
            }
          : { mode };
      const draft = {
        name: name.trim(),
        host: host.trim(),
        port,
        user: user.trim(),
        transport,
      };
      const controller = new AbortController();
      loading = controller;
      try {
        const credentials = {
          database: database.trim(),
          password,
          signal: controller.signal,
        };
        const saved = editor.id
          ? await profiles.update(editor.id, draft, credentials)
          : await profiles.create(draft, credentials);
        if (connected?.profile.id === saved.id) clearConnection();
        editor = undefined;
        await profileList(saved.id);
        send({ type: "view", view: "profiles" });
        notice(
          tr(
            "CBRF profile verified and saved.",
            "Профиль CBRF проверен и сохранён.",
          ),
        );
      } finally {
        loading = undefined;
      }
    } else if (action === "deleteProfile") {
      const profile = await known(id);
      if (
        !profile ||
        !(await ui.confirm(
          tr(
            `Remove “${profile.name}”? No database will change.`,
            `Удалить «${profile.name}»? База не изменится.`,
          ),
          tr("Remove profile", "Удалить профиль"),
        ))
      )
        return;
      await profiles.remove(profile.id);
      if (connected?.profile.id === profile.id) clearConnection();
      await profileList(profile.id);
    } else if (actions.has(action)) {
      if (!dbActions.has(action)) {
        await run(action, send, ui);
        return;
      }
      const current = connected;
      if (
        !current ||
        current.profile.id !== id ||
        (action === "export" && !current.names.has(message.database))
      )
        return;
      const fresh = await known(id);
      if (!fresh || JSON.stringify(fresh) !== JSON.stringify(current.profile)) {
        clearConnection();
        await profileList(id);
        notice(
          tr(
            "The profile changed. Connect again.",
            "Профиль изменился. Подключись заново.",
          ),
        );
        return;
      }
      const target = {
        name: fresh.name,
        config: await connectionFromProfile(fresh, {
          database:
            action === "export" ? message.database : "information_schema",
          password: current.password,
        }),
      };
      if (!closed) await run(action, send, { ...ui, target });
    }
  }

  const listener = webview.onDidReceiveMessage((message) => {
    if (
      !message ||
      typeof message !== "object" ||
      typeof message.action !== "string" ||
      closed
    )
      return;
    if (message.action === "answer") {
      if (pending && message.id === pending.id) pending.finish(message.answer);
      return;
    }
    if (message.action === "cancel") {
      cancel();
      return;
    }
    if (locked) return;
    if (
      !["ready", "validate", "saveReport", "disconnect"].includes(
        message.action,
      ) &&
      !trusted()
    )
      return;
    locked = true;
    send({ type: "locked", value: true });
    void handle(message)
      .catch((error) => notice(silentError(error)))
      .finally(() => {
        locked = false;
        send({ type: "locked", value: false });
      });
  });
  panel.onDidDispose(() => {
    closed = true;
    pending?.finish(undefined);
    loading?.abort();
    connected = undefined;
    editor = undefined;
    listener.dispose();
    dispose();
  });
  webview.html = toolsPanelHtml(
    webview,
    media,
    randomBytes(18).toString("base64"),
    tr,
    locale(),
  );
}
