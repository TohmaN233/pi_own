"use strict";
const { contextBridge, ipcRenderer } = require("electron");

if (process.isMainFrame) {
  contextBridge.exposeInMainWorld("__piOwnThumbnailBridge", Object.freeze({
    capturePage: (bounds) => ipcRenderer.invoke("pi-own:thumbnail-capture-page", bounds),
    nodeThumbnailSnapshot: () => ipcRenderer.invoke("pi-own:thumbnail-snapshot"),
    finishNodeThumbnail: (captured, error) => ipcRenderer.invoke("pi-own:thumbnail-finish", captured, error),
  }));
}
