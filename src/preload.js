const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("rotatorAPI", {
  fetch2LE: (norad) => ipcRenderer.invoke("fetch-2le", norad),

  calculateLook: (data) => ipcRenderer.invoke("calculate-look", data),

  nextPass: (data) => ipcRenderer.invoke("next-pass", data),

  groundTrack: (data) => ipcRenderer.invoke("ground-track", data),

  getLocalSubnets: () => ipcRenderer.invoke("get-local-subnets"),

  scanHorizon: (data) => ipcRenderer.invoke("scan-horizon", data),
});
