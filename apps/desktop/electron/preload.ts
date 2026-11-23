import { contextBridge, ipcRenderer, webUtils } from "electron";
import { channels, type DesktopBridge } from "./bridge.js";

const desktop: DesktopBridge = {
  getDroppedFilePath: file => webUtils.getPathForFile(file),
  pickAppOrFile: () => ipcRenderer.invoke(channels.pickAppOrFile),
  pickExportDirectory: () => ipcRenderer.invoke(channels.pickExportDirectory),
  revealInFinder: path => ipcRenderer.invoke(channels.revealInFinder, path),
  copyText: text => ipcRenderer.invoke(channels.copyText, text),
};
contextBridge.exposeInMainWorld("ecDesktop", desktop);
