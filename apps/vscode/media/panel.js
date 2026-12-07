/* global acquireVsCodeApi, document */
const vscode = acquireVsCodeApi();
const buttons = [...document.querySelectorAll("[data-action]")];
const cancel = document.getElementById("cancel");
const status = document.getElementById("status");
const report = document.getElementById("report");
for (const button of buttons)
  button.addEventListener("click", () =>
    vscode.postMessage({ action: button.dataset.action }),
  );
cancel.addEventListener("click", () =>
  vscode.postMessage({ action: "cancel" }),
);
globalThis.addEventListener("message", ({ data }) => {
  if (!data || typeof data !== "object") return;
  if (data.type === "busy" || data.type === "idle") {
    const busy = data.type === "busy";
    for (const button of buttons) button.disabled = busy;
    cancel.hidden = !busy;
    cancel.disabled = busy && !data.canCancel;
    if (!busy) status.textContent = "";
  } else if (data.type === "progress") {
    status.textContent = typeof data.text === "string" ? data.text : "";
    cancel.disabled = !data.canCancel;
  } else if (data.type === "report" && typeof data.text === "string") {
    report.textContent = data.text;
    report.hidden = false;
  }
});

vscode.postMessage({ action: "ready" });
