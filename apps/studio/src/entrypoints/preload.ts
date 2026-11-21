// The bridge between the renderer and the main process. Everything the Vue
// app may ask of Electron goes through `window.main`; nothing else of node or
// electron is reachable from the page.
import { contextBridge, ipcRenderer, IpcRendererEvent, webUtils } from "electron";
import path from "path";
import { spawnSync } from "child_process";
import type { SaveFileOptions } from "@/backend/lib/FileHelpers";
import type { NativePluginMenuItem } from "@/services/plugin/types";

type Listener = (...args: any[]) => void;

// Event objects don't survive the context bridge; listeners that expect one
// as their first argument get an empty stand-in.
const EVENT_PLACEHOLDER = Object.freeze({});

function subscribe(channel: string, listener: Listener, withEvent = true): () => void {
  const wrapped = (_event: IpcRendererEvent, ...args: any[]) => {
    if (withEvent) listener(EVENT_PLACEHOLDER, ...args);
    else listener(...args);
  };
  ipcRenderer.on(channel, wrapped);
  return () => ipcRenderer.removeListener(channel, wrapped);
}

// Window state events are suffixed with the window's current session id, which
// changes when the utility process restarts and new ports are delivered.
type WindowEvent = "maximize" | "unmaximize" | "enter-full-screen" | "leave-full-screen";
const windowEventListeners: Record<WindowEvent, Listener[]> = {
  "maximize": [],
  "unmaximize": [],
  "enter-full-screen": [],
  "leave-full-screen": [],
};
let windowEventUnsubscribers: Array<() => void> = [];

function bindWindowEvents(sId: string) {
  windowEventUnsubscribers.forEach((off) => off());
  windowEventUnsubscribers = (Object.keys(windowEventListeners) as WindowEvent[]).map((name) =>
    subscribe(`${name}-${sId}`, () => windowEventListeners[name].forEach((l) => l()), false)
  );
}

function onWindowEvent(name: WindowEvent, listener: Listener) {
  windowEventListeners[name].push(listener);
}

// The main process hands each window a MessagePort to the utility process.
// It's re-posted into the page, where UtilityConnection picks it up.
ipcRenderer.on("port", (event, message: { sId: string }) => {
  const sId = message?.sId;
  if (sId) bindWindowEvents(sId);
  window.postMessage({ type: "port", sId }, "*", event.ports);
});

const UPDATE_EVENTS = ["update-available", "manual-update", "managed-update", "update-downloaded"];

// Channel names shared with the main process (see AppEvent). Kept as literals
// so the preload doesn't pull Vue in through AppEvent's mixin.
const MENU_CLICK = "menu-click";
const WINDOW_LISTENER_COUNT = "windowListenerCount";
const WINDOW_CLOSE_RESPONSE = "windowCloseResponse";

export const api = {
  // ---- lifecycle -----------------------------------------------------------
  isReady() {
    ipcRenderer.send("ready");
  },
  requestPorts() {
    ipcRenderer.send("requestPorts");
  },
  onUtilDied(listener: Listener) {
    return subscribe("utilDied", listener);
  },
  triggerRestart() {
    ipcRenderer.send("restartApp");
  },

  // ---- generic events ------------------------------------------------------
  on(channel: string, listener: Listener) {
    return subscribe(channel, listener);
  },
  send(channel: string, ...args: any[]) {
    if (channel !== MENU_CLICK) {
      throw new Error(`Unsupported channel: ${channel}`);
    }
    ipcRenderer.send(channel, ...args);
  },
  onBksConfigChanged(listener: Listener) {
    return subscribe("bksConfigChanged", listener, false);
  },
  onWindowFocused(listener: (focused: boolean) => void) {
    return subscribe("windowFocused", listener, false);
  },
  onSystemUsesDarkColors(listener: (dark: boolean) => void) {
    return subscribe("systemUsesDarkColors", listener, false);
  },

  // ---- window --------------------------------------------------------------
  setWindowTitle(title: string) {
    ipcRenderer.send("setWindowTitle", title);
  },
  onMaximize(listener: Listener) {
    onWindowEvent("maximize", listener);
  },
  onUnmaximize(listener: Listener) {
    onWindowEvent("unmaximize", listener);
  },
  onEnterFullscreen(listener: Listener) {
    onWindowEvent("enter-full-screen", listener);
  },
  onLeaveFullscreen(listener: Listener) {
    onWindowEvent("leave-full-screen", listener);
  },
  async isMaximized(): Promise<boolean> {
    return await ipcRenderer.invoke("window:isMaximized");
  },
  async isFullscreen(): Promise<boolean> {
    return await ipcRenderer.invoke("window:isFullscreen");
  },
  async setFullScreen(value: boolean) {
    await ipcRenderer.invoke("window:setFullscreen", !!value);
  },
  async minimizeWindow() {
    await ipcRenderer.invoke("window:minimize");
  },
  async maximizeWindow() {
    await ipcRenderer.invoke("window:maximize");
  },
  async unmaximizeWindow() {
    await ipcRenderer.invoke("window:unmaximize");
  },
  async closeWindow() {
    await ipcRenderer.invoke("window:close");
  },
  setWindowListenerCount(type: string, count: number) {
    ipcRenderer.send(WINDOW_LISTENER_COUNT, type, count);
  },
  respondWindowClose(prevented: boolean) {
    ipcRenderer.send(WINDOW_CLOSE_RESPONSE, !!prevented);
  },
  async setConfirmWindowClose(enabled: boolean) {
    await ipcRenderer.invoke("window:setConfirmWindowClose", !!enabled);
  },

  // ---- menus ---------------------------------------------------------------
  enableConnectionMenuItems() {
    ipcRenderer.send("enable-connection-menu-items");
  },
  disableConnectionMenuItems() {
    ipcRenderer.send("disable-connection-menu-items");
  },
  addNativeMenuItem(item: NativePluginMenuItem) {
    ipcRenderer.send("add-native-menu-item", item);
  },
  removeNativeMenuItem(id: string) {
    ipcRenderer.send("remove-native-menu-item", id);
  },

  // ---- updates -------------------------------------------------------------
  onUpdateEvent(name: string, listener: Listener) {
    if (!UPDATE_EVENTS.includes(name)) {
      throw new Error(`Unsupported update event: ${name}`);
    }
    return subscribe(name, listener);
  },
  updaterReady() {
    ipcRenderer.send("updater-ready");
  },
  triggerDownload() {
    ipcRenderer.send("download-update");
  },
  triggerInstall() {
    ipcRenderer.send("install-update");
  },

  // ---- security ------------------------------------------------------------
  sendUserActive() {
    ipcRenderer.send("userActive");
  },

  // ---- shell / os ----------------------------------------------------------
  async fetchUsername(): Promise<string> {
    return await ipcRenderer.invoke("os:username");
  },
  openExternally(url: string) {
    ipcRenderer.send("shell:openExternal", url);
  },
  openLink(url: string) {
    ipcRenderer.send("shell:openExternal", url);
  },
  showItemInFolder(filePath: string) {
    ipcRenderer.send("shell:showItemInFolder", filePath);
  },
  async defaultExportPath(fileName: string): Promise<string> {
    return await ipcRenderer.invoke("os:defaultExportPath", fileName);
  },
  hasSshKeysPlug(): number | null {
    // snap confinement: is the ssh-keys interface connected?
    try {
      return spawnSync("snapctl", ["is-connected", "ssh-keys"]).status;
    } catch {
      return null;
    }
  },

  // ---- dialogs -------------------------------------------------------------
  showOpenDialogSync(options: Electron.OpenDialogSyncOptions): string[] | undefined {
    return ipcRenderer.sendSync("dialog:showOpenDialogSync", options);
  },
  showSaveDialogSync(options: Electron.SaveDialogSyncOptions): string | undefined {
    return ipcRenderer.sendSync("dialog:showSaveDialogSync", options);
  },
  fileHelpers: {
    async save(options: SaveFileOptions): Promise<boolean> {
      return await ipcRenderer.invoke("fileHelpers:save", options);
    },
  },

  // ---- clipboard -----------------------------------------------------------
  async writeTextToClipboard(text: string) {
    await ipcRenderer.invoke("clipboard:writeText", String(text ?? ""));
  },
  async readTextFromClipboard(): Promise<string> {
    return await ipcRenderer.invoke("clipboard:readText");
  },
  async writeImageToClipboard(data: string) {
    await ipcRenderer.invoke("clipboard:writeImage", data);
  },

  // ---- paths and files -----------------------------------------------------
  basename(p: string, ext?: string) {
    return path.basename(p, ext);
  },
  join(...parts: string[]) {
    return path.join(...parts);
  },
  getPathForFile(file: File) {
    return webUtils.getPathForFile(file);
  },
};

contextBridge.exposeInMainWorld('main', api)

// Resolved once in main; both are plain data.
contextBridge.exposeInMainWorld("platformInfo", ipcRenderer.sendSync("platformInfo"));
contextBridge.exposeInMainWorld("bksConfigSource", ipcRenderer.sendSync("bksConfigSource"));
