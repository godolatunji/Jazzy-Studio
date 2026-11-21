// The Electron main process: app lifecycle, windows, menus, the utility
// process, and the IPC the preload bridge relies on.
import "reflect-metadata";
import "source-map-support/register";
import electron, {
  app,
  BrowserWindow,
  clipboard,
  ClipboardItem,
  dialog,
  ipcMain,
  IpcMainEvent,
  MessageChannelMain,
  nativeImage,
  nativeTheme,
  protocol,
  shell,
  utilityProcess,
  UtilityProcess,
  WebContents,
} from "electron";
import os from "os";
import path from "path";
import username from "username";
import rawLog from "@bksLogger";
import mainLogger from "@/lib/log/mainLogger";
import platformInfo from "@/common/platform_info";
import bksConfig from "@/common/bksConfig";
import Connection from "@/common/appdb/Connection";
import Migration from "@/migration/index";
import { IGroupedUserSettings, UserSetting } from "@/common/appdb/models/user_setting";
import {
  buildWindow,
  bypassCloseListeners,
  getActiveWindows,
  OpenOptions,
  setConfirmWindowClose,
} from "@/background/WindowBuilder";
import NativeMenuBuilder from "@/background/NativeMenuBuilder";
import { manageUpdates } from "@/background/update_manager";
import { ProtocolBuilder } from "@/background/lib/electron/ProtocolBuilder";
import { safeOpenExternal } from "@/background/lib/electron/safeOpenExternal";
import { initializeSecurity } from "@/backend/lib/security";
import { initializeFileHelpers } from "@/backend/lib/FileHelpers";
import { uuidv4 } from "@/lib/uuid";

// eslint-disable-next-line @typescript-eslint/no-var-requires
require("@electron/remote/main").initialize();

// Registers electron-log's IPC handlers and preload so renderer log calls
// reach main (console + renderer.log). Without it every renderer log call
// fails with "logger isn't initialized in the main process".
mainLogger.initialize();

const log = rawLog.scope("main");

// Custom schemes must be registered before the app is ready.
protocol.registerSchemesAsPrivileged([
  { scheme: "app", privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
  { scheme: "plugin", privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
  { scheme: "theme", privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
]);

let settings: IGroupedUserSettings = null;
let ormConnection: Connection = null;
let appReady = false;
let quitting = false;
const pendingOpens: string[] = [];

// ---------------------------------------------------------------------------
// utility process and per-window sessions
// ---------------------------------------------------------------------------

let utility: UtilityProcess = null;

/** webContents id -> current utility session id */
const sessions = new Map<number, string>();
const trackedContents = new Set<number>();

function sendToWindows(channel: string, ...args: unknown[]) {
  getActiveWindows().forEach((win) => win.send(channel, ...args));
}

function startUtility(): UtilityProcess {
  const child = utilityProcess.fork(path.join(__dirname, "utility.js"), [], {
    serviceName: "Jazzy Studio Utility",
    stdio: "inherit",
    env: {
      ...process.env,
      bksPlatformInfo: JSON.stringify(platformInfo),
      bksConfigSource: JSON.stringify(bksConfig.source),
    },
  });

  child.on("message", (message: any) => {
    if (!message || typeof message.type !== "string") return;
    switch (message.type) {
      case "configChanged":
        try {
          bksConfig.reload(message.source);
        } catch (err) {
          log.warn("Unable to reload config in main", err);
        }
        sendToWindows("bksConfigChanged", message.source);
        break;
      case "ready":
        log.info("utility process ready");
        break;
      case "initFailed":
        log.error("utility process failed to initialize", message.error);
        break;
      default:
        log.debug("unknown message from utility", message.type);
    }
  });

  child.on("exit", (code) => {
    if (utility !== child) return;
    utility = null;
    if (quitting) return;

    log.error(`utility process exited with code ${code}, restarting`);
    sendToWindows("utilDied");
    utility = startUtility();

    // every window that had a session gets a fresh one on the new process
    for (const contents of electron.webContents.getAllWebContents()) {
      if (sessions.has(contents.id) && !contents.isDestroyed()) {
        createAndSendPorts(contents, { restarted: true });
      }
    }
  });

  return child;
}

function closeSession(contentsId: number) {
  const sId = sessions.get(contentsId);
  if (!sId) return;
  sessions.delete(contentsId);
  utility?.postMessage({ type: "close", sId });
}

function createAndSendPorts(contents: WebContents, options: { restarted?: boolean } = {}) {
  if (!utility) utility = startUtility();

  // a reloaded window starts a fresh session; the old one is closed, unless
  // the process that held it is already gone
  if (!options.restarted) closeSession(contents.id);

  const sId = uuidv4();
  const { port1, port2 } = new MessageChannelMain();
  utility.postMessage({ type: "init", sId }, [port1]);
  contents.postMessage("port", { sId }, [port2]);
  sessions.set(contents.id, sId);

  const win = getActiveWindows().find((w) => w.webContents === contents);
  if (win) win.sId = sId;

  if (!trackedContents.has(contents.id)) {
    trackedContents.add(contents.id);
    const id = contents.id;
    contents.once("destroyed", () => {
      trackedContents.delete(id);
      closeSession(id);
    });
  }
}

// ---------------------------------------------------------------------------
// windows
// ---------------------------------------------------------------------------

function openWindow(options: OpenOptions = {}) {
  buildWindow(settings, options);
}

function urlFromArgs(argv: string[]): string | undefined {
  const args = argv.slice(process.defaultApp ? 2 : 1);
  return args.find((arg) => arg && !arg.startsWith("-") && arg !== ".");
}

function openUrlOrFile(url: string) {
  if (!appReady) {
    pendingOpens.push(url);
    return;
  }
  openWindow({ url });
}

function windowFor(event: { sender: WebContents }): BrowserWindow | null {
  return BrowserWindow.fromWebContents(event.sender);
}

// ---------------------------------------------------------------------------
// IPC used by the preload bridge
// ---------------------------------------------------------------------------

function registerIpc() {
  ipcMain.on("platformInfo", (event) => {
    event.returnValue = platformInfo;
  });
  ipcMain.on("bksConfigSource", (event) => {
    event.returnValue = bksConfig.source;
  });

  ipcMain.on("requestPorts", (event: IpcMainEvent) => {
    createAndSendPorts(event.sender);
  });
  ipcMain.on("ready", (event) => {
    log.debug("renderer ready", event.sender.id);
  });
  ipcMain.on("restartApp", () => {
    bypassCloseListeners();
    app.relaunch();
    app.quit();
  });

  // window controls (custom title bar)
  ipcMain.handle("window:isMaximized", (event) => !!windowFor(event)?.isMaximized());
  ipcMain.handle("window:isFullscreen", (event) => !!windowFor(event)?.isFullScreen());
  ipcMain.handle("window:setFullscreen", (event, value: boolean) => windowFor(event)?.setFullScreen(!!value));
  ipcMain.handle("window:minimize", (event) => windowFor(event)?.minimize());
  ipcMain.handle("window:maximize", (event) => windowFor(event)?.maximize());
  ipcMain.handle("window:unmaximize", (event) => windowFor(event)?.unmaximize());
  ipcMain.handle("window:close", (event) => windowFor(event)?.close());
  ipcMain.handle("window:setConfirmWindowClose", async (_event, enabled: boolean) => {
    await setConfirmWindowClose(settings, !!enabled);
  });

  // os / shell
  ipcMain.handle("os:username", async () => {
    try {
      return (await username()) || os.userInfo().username;
    } catch {
      return os.userInfo().username;
    }
  });
  ipcMain.handle("os:defaultExportPath", (_event, fileName: string) => {
    return path.join(platformInfo.downloadsDirectory, path.basename(String(fileName || "")));
  });
  ipcMain.on("shell:openExternal", (_event, url: string) => {
    safeOpenExternal(url);
  });
  ipcMain.on("shell:showItemInFolder", (_event, filePath: string) => {
    if (typeof filePath === "string" && filePath) shell.showItemInFolder(filePath);
  });

  // dialogs
  ipcMain.on("dialog:showOpenDialogSync", (event, options) => {
    const win = windowFor(event);
    event.returnValue = win ? dialog.showOpenDialogSync(win, options) : dialog.showOpenDialogSync(options);
  });
  ipcMain.on("dialog:showSaveDialogSync", (event, options) => {
    const win = windowFor(event);
    event.returnValue = win ? dialog.showSaveDialogSync(win, options) : dialog.showSaveDialogSync(options);
  });

  // clipboard
  ipcMain.handle("clipboard:writeText", async (_event, text: string) => {
    await clipboard.writeText(String(text ?? ""));
  });
  ipcMain.handle("clipboard:readText", async () => await clipboard.readText());
  ipcMain.handle("clipboard:writeImage", async (_event, data: string) => {
    if (typeof data !== "string" || !data) throw new Error("No image data");
    const image = data.startsWith("data:")
      ? nativeImage.createFromDataURL(data)
      : nativeImage.createFromBuffer(Buffer.from(data, "base64"));
    if (image.isEmpty()) throw new Error("Invalid image data");
    const png = new Blob([new Uint8Array(image.toPNG())], { type: "image/png" });
    await clipboard.write([new ClipboardItem({ "image/png": png })]);
  });
}

// ---------------------------------------------------------------------------
// startup
// ---------------------------------------------------------------------------

async function initAppDb() {
  ormConnection = new Connection(platformInfo.appDbPath, false);
  await ormConnection.connect();
  const migrator = new Migration(ormConnection, platformInfo.environment);
  await migrator.run();
  settings = await UserSetting.all();
}

async function onReady() {
  await initAppDb();

  ProtocolBuilder.createAppProtocol();
  ProtocolBuilder.createPluginProtocol();
  ProtocolBuilder.createThemeProtocol();

  registerIpc();
  initializeFileHelpers();
  initializeSecurity();

  const menu = new NativeMenuBuilder(electron, settings, bksConfig as unknown as IBksConfig);
  menu.initialize();

  nativeTheme.on("updated", () => {
    sendToWindows("systemUsesDarkColors", nativeTheme.shouldUseDarkColors);
  });

  utility = startUtility();

  try {
    manageUpdates(!!settings.useBeta?.value);
  } catch (err) {
    log.error("Unable to start the update manager", err);
  }

  appReady = true;

  const initialUrl = urlFromArgs(process.argv);
  const queued = pendingOpens.splice(0);
  const toOpen = [...(initialUrl ? [initialUrl] : []), ...queued];
  if (toOpen.length) {
    toOpen.forEach((url) => openWindow({ url }));
  } else {
    openWindow();
  }
}

// macOS: double-clicking a database file, or dropping one on the dock icon
app.on("open-file", (event, filePath) => {
  event.preventDefault();
  openUrlOrFile(filePath);
});

app.on("open-url", (event, url) => {
  event.preventDefault();
  openUrlOrFile(url);
});

app.on("activate", () => {
  if (appReady && getActiveWindows().length === 0) openWindow();
});

app.on("window-all-closed", () => {
  if (!platformInfo.isMac) app.quit();
});

app.on("before-quit", () => {
  quitting = true;
});

app.on("will-quit", () => {
  quitting = true;
  try {
    utility?.kill();
  } catch (err) {
    log.debug("Error stopping utility process", err);
  }
  ormConnection?.disconnect().catch(() => undefined);
});

process.on("uncaughtException", (err) => {
  log.error("Uncaught exception in main process", err);
});

process.on("unhandledRejection", (reason) => {
  log.error("Unhandled rejection in main process", reason);
});

app.whenReady()
  .then(onReady)
  .catch((err) => {
    log.error("Failed to start", err);
    dialog.showErrorBox("Unable to start", err?.stack || String(err));
    app.exit(1);
  });
