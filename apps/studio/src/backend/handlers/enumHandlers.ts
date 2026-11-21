import fs from "fs";
import path from "path";
import rawLog from "@bksLogger";
import platformInfo from "@/common/platform_info";
import { state } from "@/handlers/handlerState";

const log = rawLog.scope("enumHandlers");

/** User-provided enums for the `__format__enum__<name>` query magic. */
export function enumFilePath(): string {
  return path.join(platformInfo.userDirectory, "enums.json");
}

export interface IEnumHandlers {
  "enum/init": ({ sId }: { sId: string }) => Promise<void>;
  "enum/load": ({ sId }: { sId: string }) => Promise<any[]>;
}

function notifyChanged(sId: string) {
  try {
    state(sId)?.port?.postMessage({ type: "enumFileChanged" });
  } catch (err) {
    log.debug("Unable to notify renderer of enum change", err);
  }
}

export const EnumHandlers: IEnumHandlers = {
  "enum/init": async function ({ sId }) {
    const st = state(sId);
    if (!st || st.enumsInitialized) return;

    const file = enumFilePath();
    const dir = path.dirname(file);
    const fileName = path.basename(file);

    try {
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      // Watch the directory, not the file: the file may not exist yet, and
      // editors often replace it rather than write in place.
      st.watcher = fs.watch(dir, (_event, changed) => {
        if (!changed || changed.toString() === fileName) {
          notifyChanged(sId);
        }
      });
    } catch (err) {
      log.warn("Unable to watch enum file", err);
    }

    st.enumsInitialized = true;
  },

  "enum/load": async function () {
    const file = enumFilePath();
    if (!fs.existsSync(file)) return [];

    try {
      const content = await fs.promises.readFile(file, "utf-8");
      if (!content.trim()) return [];
      const parsed = JSON.parse(content);
      if (!Array.isArray(parsed)) {
        log.warn(`${file} must contain an array of enums`);
        return [];
      }
      return parsed;
    } catch (err) {
      log.error(`Unable to read ${file}`, err);
      return [];
    }
  },
};
