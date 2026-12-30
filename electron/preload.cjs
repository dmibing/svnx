const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("revx", {
  startupReady: () => ipcRenderer.send("revx:startup-ready"),
  softwareUpdate: (action) =>
    ipcRenderer.invoke("revx:software-update", action),
  bootstrap: () => ipcRenderer.invoke("revx:bootstrap"),
  run: (request) => ipcRenderer.invoke("revx:run", request),
  cancel: (id) => ipcRenderer.invoke("revx:cancel", id),
  copyText: (text) => ipcRenderer.invoke("revx:copy-text", text),
  openWorkspace: () => ipcRenderer.invoke("revx:open"),
  chooseCheckout: () => ipcRenderer.invoke("revx:checkout-directory"),
  removeWorkspace: (id) => ipcRenderer.invoke("revx:remove", id),
  settings: (patch) => ipcRenderer.invoke("revx:settings", patch),
  chooseEngine: () => ipcRenderer.invoke("revx:engine"),
  chooseGitEngine: () => ipcRenderer.invoke("revx:git-engine"),
  chooseExternalTool: () => ipcRenderer.invoke("revx:external-tool"),
  externalDiff: (params) => ipcRenderer.invoke("revx:external-diff", params),
  ai: (request) => ipcRenderer.invoke("revx:ai", request),
  reveal: (params) => ipcRenderer.invoke("revx:reveal", params),
  onEvent: (callback) => {
    const listener = (_, event) => callback(event);
    ipcRenderer.on("revx:event", listener);
    return () => ipcRenderer.removeListener("revx:event", listener);
  },
});
