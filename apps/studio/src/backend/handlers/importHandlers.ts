import { checkConnection, errorMessages, state } from '@/handlers/handlerState'
import { uuidv4 } from '@/lib/uuid'
import ImportClass from '@/lib/import'
import { createImporter } from '@/backend/lib/import'
import { BaseImporter, FilePreview } from '@/backend/lib/import/BaseImporter'

interface ImporterArgs { id: string, sId: string }

export interface IImportHandlers {
  'import/init': (args: { options: any, sId: string }) => Promise<string>,
  'import/allowChangeSettings': (args: ImporterArgs) => Promise<boolean>,
  'import/getAutodetectedSettings': (args: ImporterArgs) => Promise<Record<string, boolean>>,
  'import/excel/getSheets': (args: ImporterArgs) => Promise<string[]>,
  'import/setOptions': (args: ImporterArgs & { options: any }) => Promise<void>,
  'import/getFilePreview': (args: ImporterArgs) => Promise<{ data: any[], columns: { title: string, field: string }[] }>,
  'import/getFileAttributes': (args: ImporterArgs) => Promise<{ meta: { fields: string[] } }>,
  'import/generateColumnTypesFromFile': (args: ImporterArgs) => Promise<{ columnName: string, primary: boolean, dataTypes: Set<string> }[]>,
  'import/mapper': (args: ImporterArgs & { dataToMap: any[] }) => Promise<{ fileColumn: string, tableColumn: string }[]>,
  'import/getImportPreview': (args: ImporterArgs) => Promise<any[]>,
  'import/importFile': (args: ImporterArgs & { createTableSql?: string }) => Promise<{ rowsImported: number }>,
  'import/remove': (args: ImporterArgs) => Promise<void>,
}

function getImporter(sId: string, id: string): ImportClass {
  const importer = state(sId).imports.get(id)
  if (!importer) throw new Error(errorMessages.noImport)
  return importer
}

async function preview(importer: ImportClass): Promise<FilePreview> {
  const result = await importer.getPreview()
  return {
    data: result?.data ?? [],
    meta: { fields: result?.meta?.fields ?? [] },
  }
}

export const ImportHandlers: IImportHandlers = {
  'import/init': async function({ options, sId }) {
    checkConnection(sId)
    const importer = createImporter(options, state(sId).connection)
    const id = uuidv4()
    state(sId).imports.set(id, importer)
    return id
  },

  'import/allowChangeSettings': async function({ id, sId }) {
    return getImporter(sId, id).allowChangeSettings()
  },

  'import/getAutodetectedSettings': async function({ id, sId }) {
    return getImporter(sId, id).autodetectedSettings()
  },

  'import/excel/getSheets': async function({ id, sId }) {
    return await getImporter(sId, id).getSheets()
  },

  'import/setOptions': async function({ id, options, sId }) {
    getImporter(sId, id).setOptions(options)
  },

  'import/getFilePreview': async function({ id, sId }) {
    const importer = getImporter(sId, id)
    const { columns, data } = importer.mapRawData(await preview(importer))
    return { columns, data }
  },

  'import/getFileAttributes': async function({ id, sId }) {
    const { meta } = await preview(getImporter(sId, id))
    return { meta }
  },

  'import/generateColumnTypesFromFile': async function({ id, sId }) {
    return await getImporter(sId, id).generateColumnTypesFromFile()
  },

  'import/mapper': async function({ id, dataToMap, sId }) {
    return getImporter(sId, id).mapper(dataToMap ?? [])
  },

  'import/getImportPreview': async function({ id, sId }) {
    const importer = getImporter(sId, id)
    const { data } = await preview(importer)
    if (!importer.options?.importMap?.length) return []
    return importer.mapData(data)
  },

  'import/importFile': async function({ id, createTableSql, sId }) {
    checkConnection(sId)
    const importer = getImporter(sId, id)
    // The connection may have been swapped (reconnect, database switch) since init.
    importer.connection = state(sId).connection
    await importer.importFile(createTableSql ?? null)
    const rowsImported = importer instanceof BaseImporter ? importer.rowsImported : 0
    return { rowsImported }
  },

  'import/remove': async function({ id, sId }) {
    state(sId).imports.delete(id)
  },
}
