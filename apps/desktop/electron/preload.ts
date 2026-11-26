import { contextBridge, ipcRenderer, webUtils } from "electron";
import { channels, type DesktopBridge } from "./bridge.js";

const initialTheme = process.argv.find(arg => arg.startsWith("--ec-theme="))?.slice("--ec-theme=".length);
const desktop: DesktopBridge = {
  initialTheme: initialTheme === "light" || initialTheme === "dark" || initialTheme === "system" ? initialTheme : undefined,
  getDroppedFilePath: file => webUtils.getPathForFile(file),
  pickAppOrFile: kind => ipcRenderer.invoke(channels.pickAppOrFile, kind),
  pickExportDirectory: kind => ipcRenderer.invoke(channels.pickExportDirectory, kind),
  revealInFinder: path => ipcRenderer.invoke(channels.revealInFinder, path),
  copyText: text => ipcRenderer.invoke(channels.copyText, text),
  setTheme: theme => ipcRenderer.invoke(channels.setTheme, theme),
};
contextBridge.exposeInMainWorld("ecDesktop", desktop);
