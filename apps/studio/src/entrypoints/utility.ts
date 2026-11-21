// The utility process: owns database connections, the app database and the
// plugin/theme managers. Each renderer window talks to it over its own
// MessagePort, delivered by the main process together with a session id.
import "reflect-metadata";
import "source-map-support/register";
import type { MessageEvent, MessagePortMain } from "electron";
import rawLog from "@bksLogger";
import platformInfo from "@/common/platform_info";
import bksConfig from "@/common/bksConfig";
import Connection from "@/common/appdb/Connection";
import { newState, removeState, state } from "@/handlers/handlerState";
import { context } from "@/handlers/handlerContext";
import { buildHandlers, HandlerMap } from "@/backend/handlers/handlers";
import PluginManager from "@/services/plugin/PluginManager";
import ExtensionFileManager from "@/services/extension/ExtensionFileManager";
import { BundledPluginModule, ConfigurationModule, RegistryModule } from "@/services/plugin/modules";
import { ThemeManager } from "@/services/theme/ThemeManager";
import { ThemeConfigurationModule } from "@/services/theme/modules/ThemeConfigurationModule";
import { ThemeAutoUpdateModule } from "@/services/theme/modules/ThemeAutoUpdateModule";
import { ThemeFileChangedModule } from "@/services/theme/modules/ThemeFileChangedModule";
import { createDefaultRegistry, DriverDepFileManager, DriverDepManager } from "@/services/driverDeps";
import "@/common/initializers/big_int_initializer";

const log = rawLog.scope("utility");

type InitMessage = { type: "init"; sId: string };
type CloseMessage = { type: "close"; sId: string };
type ParentMessage = InitMessage | CloseMessage | { type: string; [key: string]: unknown };

type Request = { id: string; name: string; args?: Record<string, any> };

let handlers: HandlerMap = buildHandlers();
let ormConnection: Connection = null;

const ready: Promise<void> = initialize();

async function initialize() {
  ormConnection = new Connection(platformInfo.appDbPath, false);
  await ormConnection.connect();

  const driverDepManager = new DriverDepManager({
    fileManager: new DriverDepFileManager({
      driverDepsDirectory: platformInfo.driverDepsDirectory,
      userAgent: `JazzyStudio/${platformInfo.appVersion}`,
    }),
    registry: createDefaultRegistry(),
    platform: platformInfo.platform as "linux" | "mac" | "windows",
    arch: platformInfo.isArm ? "arm64" : "x64",
  });
  try {
    await driverDepManager.initialize();
  } catch (err) {
    log.error("Driver dependency manager failed to initialize", err);
  }
  handlers = buildHandlers({ driverDepManager });

  const pluginManager = new PluginManager({
    fileManager: new ExtensionFileManager({ root: platformInfo.pluginsDirectory }),
    appVersion: platformInfo.appVersion,
  });
  pluginManager.registerModule(BundledPluginModule);
  pluginManager.registerModule(ConfigurationModule.with({ config: bksConfig }));
  pluginManager.registerModule(RegistryModule.with({ config: bksConfig }));
  context.pluginManager = pluginManager;

  const themeManager = new ThemeManager({
    fileManager: new ExtensionFileManager({ root: platformInfo.themesDirectory }),
  });
  themeManager.registerModule(ThemeConfigurationModule.with({ config: bksConfig }));
  themeManager.registerModule(ThemeAutoUpdateModule.with({ config: bksConfig }));
  themeManager.registerModule(ThemeFileChangedModule);
  context.themeManager = themeManager;

  // These reach out to registries; don't hold up the windows waiting on them.
  pluginManager.initialize().catch((err) => log.error("Plugin manager failed to initialize", err));
  themeManager.initialize().catch((err) => log.error("Theme manager failed to initialize", err));

  log.info("utility process ready");
}

function serializeError(id: string, err: any) {
  return {
    id,
    type: "error",
    error: err?.message ?? String(err),
    stack: err?.stack,
    errorName: err?.name,
    errorCode: err?.code,
    errorDetail: err?.detail,
    errorHint: err?.hint,
  };
}

function safePost(port: MessagePortMain, message: unknown) {
  try {
    port.postMessage(message);
  } catch (err) {
    // usually a reply that can't be structured-cloned
    log.error("Unable to post reply", err);
    const id = (message as any)?.id;
    if (id) {
      try {
        port.postMessage(serializeError(id, new Error(`Unable to send result: ${err?.message ?? err}`)));
      } catch (inner) {
        log.error("Unable to post error reply", inner);
      }
    }
  }
}

async function runHandler(port: MessagePortMain, sId: string, request: Request) {
  const { id, name } = request;
  const args = { ...(request.args || {}), sId };

  try {
    await ready;
    const handler = handlers[name];
    if (!handler) {
      throw new Error(`Invalid handler name: ${name}`);
    }
    const data = await handler(args);
    safePost(port, { id, type: "reply", data });
  } catch (err) {
    log.error(`Handler ${name} failed`, err);
    safePost(port, serializeError(id, err));
  }
}

function attachPort(sId: string, port: MessagePortMain) {
  if (state(sId)) {
    // a re-sent port for the same session replaces the old one
    try {
      state(sId).port?.close();
    } catch (err) {
      log.debug("Error closing previous port", err);
    }
  } else {
    newState(sId);
  }

  state(sId).port = port;
  port.on("message", (event: MessageEvent) => {
    const request = event.data as Request;
    if (!request || typeof request.name !== "string") {
      log.debug("Ignoring malformed request", request);
      return;
    }
    runHandler(port, sId, request);
  });
  port.on("close", () => {
    log.debug("port closed for", sId);
  });
  port.start();
}

async function closeSession(sId: string) {
  const st = state(sId);
  if (!st) return;
  try {
    st.watcher = null;
    for (const timer of st.transactionTimeouts.values()) clearTimeout(timer);
    st.transactionTimeouts.clear();
    if (st.connection) {
      await st.connection.disconnect();
    }
  } catch (err) {
    log.warn("Error closing session connection", err);
  }
  try {
    st.port?.close();
  } catch (err) {
    log.debug("Error closing port", err);
  }
  await removeState(sId);
}

process.parentPort.on("message", (event: MessageEvent) => {
  const message = event.data as ParentMessage;
  if (!message || typeof message.type !== "string") return;

  switch (message.type) {
    case "init": {
      const port = event.ports?.[0];
      const sId = (message as InitMessage).sId;
      if (!port || !sId) {
        log.error("init message without a port or session id");
        return;
      }
      attachPort(sId, port);
      break;
    }
    case "close":
      closeSession((message as CloseMessage).sId).catch((err) => log.error("close failed", err));
      break;
    case "configChanged":
      // main reloaded the config files
      try {
        bksConfig.reload((message as any).source);
      } catch (err) {
        log.warn("Unable to reload config", err);
      }
      break;
    default:
      log.debug("Unknown message from main", message.type);
  }
});

process.on("uncaughtException", (err) => {
  log.error("Uncaught exception in utility process", err);
});

process.on("unhandledRejection", (reason) => {
  log.error("Unhandled rejection in utility process", reason);
});

ready.then(() => {
  process.parentPort.postMessage({ type: "ready" });
}).catch((err) => {
  log.error("Utility process failed to initialize", err);
  process.parentPort.postMessage({ type: "initFailed", error: err?.message ?? String(err) });
});
