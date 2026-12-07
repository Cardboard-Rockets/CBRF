/* global acquireVsCodeApi, document */
const vscode = acquireVsCodeApi();
const get = (id) => document.getElementById(id);
const send = (action, data = {}) => {
  get("notice").hidden = true;
  vscode.postMessage({ action, ...data });
};
const profile = get("profile");
const database = get("database");
const form = get("profile-form");
const field = (name) => form.elements.namedItem(name);
const dbActions = new Set(["import", "export", "dryRun"]);
const actions = [...document.querySelectorAll("[data-action]")];
let selected = "";
let managing = "";
let saved = [];
let connected = false;
let locked = false;
let busy = false;
let prompt;
let previousFocus;

function option(value, label) {
  const item = document.createElement("option");
  item.value = value;
  item.textContent = label;
  return item;
}

function controls() {
  database.disabled = !connected;
  get("connect").hidden = !selected || connected;
  get("actions").hidden = !selected;
  get("edit").disabled = !managing;
  get("remove").disabled = !managing;
  for (const id of ["workspace", "manage", "edit-fields"])
    get(id).disabled = locked;
  get("more").inert = locked;
  for (const button of actions) {
    button.disabled =
      locked ||
      (dbActions.has(button.dataset.action) && !connected) ||
      (button.dataset.action === "export" && !database.value);
  }
  get("cancel").hidden = !busy;
}

function show(view, focus = true) {
  for (const name of ["main", "profiles", "editor"])
    get(name + "-view").hidden = view !== name;
  if (focus) {
    if (view === "main") profile.focus();
    else
      get(view + "-view")
        .querySelector("h2")
        .focus();
  }
}

function setDatabases(names, isConnected = false) {
  const placeholder = database.options[0];
  connected = isConnected;
  database.replaceChildren(
    placeholder,
    ...names.map((name) => option(name, name)),
  );
  database.value = "";
  controls();
}

function updateProfiles() {
  const placeholder = profile.options[0];
  profile.replaceChildren(
    placeholder,
    ...saved.map(({ id, name }) => option(id, name)),
    option("...", "…"),
  );
  profile.value = selected;
  const rows = saved.map(({ id, name, host, port, user }) => {
    const row = document.createElement("tr");
    const cell = row.insertCell();
    const label = document.createElement("label");
    const radio = document.createElement("input");
    radio.type = "radio";
    radio.name = "managed-profile";
    radio.checked = id === managing;
    radio.addEventListener("change", () => {
      managing = id;
      controls();
    });
    label.append(radio, name);
    cell.append(label);
    row.insertCell().textContent = host + ":" + port;
    row.insertCell().textContent = user;
    return row;
  });
  get("profiles").replaceChildren(...rows);
  get("empty").hidden = rows.length > 0;
  controls();
}

profile.addEventListener("change", () => {
  if (profile.value === "...") {
    profile.value = selected;
    managing = selected;
    updateProfiles();
    show("profiles");
    return;
  }
  selected = profile.value;
  get("password").value = "";
  setDatabases([]);
  send("disconnect");
  if (selected) get("password").focus();
});
database.addEventListener("change", controls);
get("connect").addEventListener("submit", (event) => {
  event.preventDefault();
  const password = get("password");
  send("connect", { id: selected, password: password.value });
  password.value = "";
});
get("profiles-back").addEventListener("click", () => show("main"));
get("edit-back").addEventListener("click", () => {
  field("password").value = "";
  show("profiles");
});
get("create").addEventListener("click", () => send("edit", { id: "" }));
get("edit").addEventListener("click", () => send("edit", { id: managing }));
get("remove").addEventListener("click", () =>
  send("deleteProfile", { id: managing }),
);
function tlsFields() {
  get("tls-fields").hidden = field("mode").value !== "tls";
}
field("mode").addEventListener("change", tlsFields);
for (const button of document.querySelectorAll("[data-pem], [data-clear]")) {
  button.addEventListener("click", () => {
    if (button.dataset.pem) send("choosePem", { field: button.dataset.pem });
    else send("clearPem", { field: button.dataset.clear });
  });
}
form.addEventListener("submit", (event) => {
  event.preventDefault();
  const values = {};
  for (const name of [
    "name",
    "host",
    "user",
    "database",
    "mode",
    "serverName",
    "password",
  ])
    values[name] = field(name).value;
  send("saveProfile", { ...values, port: field("port").valueAsNumber });
  field("password").value = "";
});
for (const button of actions) {
  button.addEventListener("click", () => {
    get("more").open = false;
    send(button.dataset.action, {
      id: selected,
      ...(button.dataset.action === "export"
        ? { database: database.value }
        : {}),
    });
  });
}
get("more").addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    get("more").open = false;
    get("more").querySelector("summary").focus();
  }
});
get("cancel").addEventListener("click", () => send("cancel"));

function answer(value) {
  if (prompt) send("answer", { id: prompt.id, answer: value });
}
get("dismiss").addEventListener("click", () => answer(null));
get("prompt").addEventListener("keydown", (event) => {
  if (event.key === "Escape") answer(null);
});
get("prompt-form").addEventListener("submit", (event) => {
  event.preventDefault();
  if (!prompt) return;
  if (prompt.mode === "confirm") return answer(true);
  const items = [...get("choices").querySelectorAll("input:checked")];
  const indexes = items.map((item) => Number(item.value));
  answer(prompt.mode === "many" ? indexes : (indexes[0] ?? null));
});

globalThis.addEventListener("message", ({ data }) => {
  if (!data || typeof data !== "object") return;
  if (data.type === "locked") {
    locked = data.value;
    controls();
  } else if (data.type === "profiles") {
    saved = data.profiles;
    if (!saved.some(({ id }) => id === selected)) {
      selected = "";
      setDatabases([]);
    }
    managing = saved.some(({ id }) => id === data.changed) ? data.changed : "";
    updateProfiles();
  } else if (data.type === "databases") {
    setDatabases(data.names, data.connected === true);
  } else if (data.type === "edit") {
    form.reset();
    for (const [name, value] of Object.entries(data.fields))
      field(name).value = value;
    field("database").value = "information_schema";
    for (const [name, label] of Object.entries(data.files))
      get(name).textContent = label;
    const title = get("editor-title");
    title.textContent = data.editing
      ? title.dataset.edit
      : title.dataset.create;
    tlsFields();
    show("editor");
  } else if (data.type === "pem") {
    get(data.field).textContent = data.label;
  } else if (data.type === "view") {
    show(data.view);
  } else if (data.type === "notice") {
    get("notice").textContent = data.text;
    get("notice").hidden = false;
  } else if (data.type === "prompt") {
    prompt = data;
    previousFocus = document.activeElement;
    get("views").inert = true;
    get("prompt-title").textContent = data.title;
    get("prompt-detail").textContent = data.detail ?? "";
    get("prompt-detail").hidden = !data.detail;
    get("accept").textContent = data.accept ?? get("accept").dataset.continue;
    get("choices").replaceChildren(
      ...(data.choices ?? []).map(({ label, description }, i) => {
        const row = document.createElement("label");
        const item = document.createElement("input");
        item.name = "choice";
        item.type = data.mode === "many" ? "checkbox" : "radio";
        item.value = String(i);
        if (data.mode === "one" && i === 0) item.required = true;
        row.append(item, description ? label + ": " + description : label);
        return row;
      }),
    );
    get("prompt").hidden = false;
    get("prompt-title").focus();
  } else if (data.type === "dismiss" && prompt?.id === data.id) {
    prompt = undefined;
    get("prompt").hidden = true;
    get("choices").replaceChildren();
    get("views").inert = false;
    previousFocus?.focus();
  } else if (data.type === "busy" || data.type === "idle") {
    busy = data.type === "busy";
    get("cancel").disabled = busy && !data.canCancel;
    if (!busy) get("status").textContent = "";
    controls();
  } else if (data.type === "progress") {
    get("status").textContent = data.text;
    get("cancel").disabled = !data.canCancel;
  } else if (data.type === "report" && typeof data.text === "string") {
    get("report").textContent = data.text;
    get("report").hidden = false;
  }
});

send("ready");
