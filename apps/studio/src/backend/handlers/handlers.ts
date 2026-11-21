import { AppDbHandlers } from "@/handlers/appDbHandlers";
import { ConfigHandlers } from "@/handlers/configHandlers";
import { DriverDepHandlers } from "@/handlers/driverDepHandlers";
import { FileHandlers } from "@/handlers/fileHandlers";
import { FormatterPresetHandlers } from "@/handlers/formatterPresetHandlers";
import { GeneratorHandlers } from "@/handlers/generatorHandlers";
import { LockHandlers } from "@/handlers/lockHandlers";
import { PluginHandlers } from "@/handlers/pluginHandlers";
import { QueryHandlers } from "@/handlers/queryHandlers";
import { TabHistoryHandlers } from "@/handlers/tabHistoryHandlers";
import { TempHandlers } from "@/handlers/tempHandlers";
import { ThemeHandlers } from "@/handlers/themeHandlers";
import { WorkspaceHandlers } from "@/handlers/workspaceHandlers";
import { DriverDepManager } from "@/services/driverDeps";

import { ConnHandlers } from "./connHandlers";
import { EnumHandlers } from "./enumHandlers";
import { ImportHandlers } from "./importHandlers";
import { ExportHandlers } from "./exportHandlers";
import { BackupHandlers } from "./backupHandlers";
import { CliHandlers } from "./cliHandlers";
import { AwsHandlers } from "./awsHandlers";

export type Handler = (args: any) => Promise<any> | any;
export type HandlerMap = Record<string, Handler>;

/** Every handler that needs no runtime dependencies, keyed by message name. */
export const Handlers: HandlerMap = {
  ...ConnHandlers,
  ...QueryHandlers,
  ...GeneratorHandlers,
  ...AppDbHandlers,
  ...ConfigHandlers,
  ...FileHandlers,
  ...FormatterPresetHandlers,
  ...LockHandlers,
  ...PluginHandlers,
  ...TabHistoryHandlers,
  ...TempHandlers,
  ...ThemeHandlers,
  ...WorkspaceHandlers,
  ...EnumHandlers,
  ...ImportHandlers,
  ...ExportHandlers,
  ...BackupHandlers,
  ...CliHandlers,
  ...AwsHandlers,
};

export interface HandlerDependencies {
  driverDepManager?: DriverDepManager;
}

/** The full handler map, including handlers built around runtime services. */
export function buildHandlers(deps: HandlerDependencies = {}): HandlerMap {
  return {
    ...Handlers,
    ...(deps.driverDepManager ? DriverDepHandlers(deps.driverDepManager) : {}),
  };
}

export default Handlers;
