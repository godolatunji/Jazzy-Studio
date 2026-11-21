import rawLog from '@bksLogger'
import { checkConnection, errorMessages, state } from '@/handlers/handlerState'
import { TransportExport } from '@/common/transport/TransportExport'
import { CsvExporter, Export, JsonExporter, JsonLineExporter, SqlExporter } from '@/lib/export'
import { ExportProgress, ExportStatus, StartExportOptions } from '@/lib/export/models'

const log = rawLog.scope('exportHandlers')

/** Exports in a batch (multi-table export) that run at the same time. */
const BATCH_CONCURRENCY = 2

type AddExportOptions = StartExportOptions & { managerNotify?: boolean }

export interface IExportHandlers {
  'export/add': (args: { options: AddExportOptions, sId: string }) => Promise<TransportExport>,
  'export/start': (args: { id: string, sId: string }) => Promise<void>,
  'export/batch': (args: { ids: string[], sId: string }) => Promise<void>,
  'export/cancel': (args: { id: string, sId: string }) => Promise<void>,
  'export/remove': (args: { id: string, sId: string }) => Promise<void>,
  'export/removeInactive': (args: { sId: string }) => Promise<TransportExport[]>,
  'export/retryFailed': (args: { sId: string }) => Promise<void>,
  'export/status': (args: { id: string, sId: string }) => Promise<ExportStatus>,
  'export/error': (args: { id: string, sId: string }) => Promise<{ message: string, name?: string } | null>,
  'export/name': (args: { id: string, sId: string }) => Promise<string>,
}

function toTransport(exporter: Export): TransportExport {
  return {
    id: exporter.id,
    status: exporter.status,
    filePath: exporter.filePath,
    percentComplete: exporter.percentComplete,
  }
}

function getExporter(sId: string, id: string): Export {
  const exporter = state(sId).exports.get(id)
  if (!exporter) throw new Error(errorMessages.noExport)
  return exporter
}

function buildExporter(sId: string, options: AddExportOptions): Export {
  const connection = state(sId).connection
  const table = options.table ?? null
  const query = options.query ?? ''
  const queryName = options.queryName ?? ''
  const exportOptions = {
    chunkSize: options.options?.chunkSize || 100,
    deleteOnAbort: options.options?.deleteOnAbort ?? true,
  }
  const includeFilter = options.options?.includeFilter !== false
  const filters = includeFilter ? (options.filters ?? []) : []
  const outputOptions = options.outputOptions ?? {}
  const managerNotify = options.managerNotify ?? true

  if (!options.filePath) throw new Error('No output file selected')
  if (!table && !query) throw new Error('Nothing to export: no table or query given')

  switch (options.exporter) {
    case 'csv':
      return new CsvExporter(options.filePath, connection, table, query, queryName, filters, exportOptions, {
        ...outputOptions,
        header: outputOptions.header ?? true,
        delimiter: outputOptions.delimiter || ',',
      }, managerNotify)
    case 'json':
      return new JsonExporter(options.filePath, connection, table, query, queryName, filters, exportOptions, outputOptions, managerNotify)
    case 'jsonl':
      return new JsonLineExporter(options.filePath, connection, table, query, queryName, filters, exportOptions, managerNotify)
    case 'sql':
      return new SqlExporter(options.filePath, connection, table, query, queryName, filters, exportOptions, outputOptions, managerNotify)
    default:
      throw new Error(`Unsupported export format: ${options.exporter}`)
  }
}

function isRunning(exporter: Export): boolean {
  return exporter.status === ExportStatus.Exporting
}

function isFailed(exporter: Export): boolean {
  return [ExportStatus.Error, ExportStatus.Aborted].includes(exporter.status)
}

async function runExport(sId: string, exporter: Export): Promise<void> {
  if (isRunning(exporter)) return
  // Pick up a reconnected client, and clear any error from a previous attempt.
  if (state(sId)?.connection) exporter.connection = state(sId).connection
  exporter.error = null
  try {
    await exporter.exportToFile()
  } catch (e) {
    // exportToFile handles its own errors, but cleanup (unlinking a partial
    // file) can still throw.
    exporter.error = exporter.error ?? e
    if (exporter.status !== ExportStatus.Error) exporter.status = ExportStatus.Error
  }
  if (exporter.status === ExportStatus.Error) {
    log.warn(`Export ${exporter.id} failed`, exporter.error)
  }
}

async function runAll(sId: string, exporters: Export[], concurrency = BATCH_CONCURRENCY): Promise<void> {
  const queue = [...exporters]
  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, queue.length)) }, async () => {
    while (queue.length) {
      const next = queue.shift()
      await runExport(sId, next)
    }
  })
  await Promise.all(workers)
}

export const ExportHandlers: IExportHandlers = {
  'export/add': async function({ options, sId }) {
    checkConnection(sId)
    const exporter = buildExporter(sId, options)
    const id = exporter.id
    exporter.onProgress((progress: ExportProgress) => {
      try {
        state(sId)?.port?.postMessage({ type: `onExportProgress/${id}`, input: progress })
      } catch {
        // Port may be closed if the renderer went away mid-export
      }
    })
    state(sId).exports.set(id, exporter)
    return toTransport(exporter)
  },

  'export/start': async function({ id, sId }) {
    checkConnection(sId)
    await runExport(sId, getExporter(sId, id))
  },

  'export/batch': async function({ ids, sId }) {
    checkConnection(sId)
    const exporters = (ids ?? []).map((id) => getExporter(sId, id))
    await runAll(sId, exporters)
  },

  'export/cancel': async function({ id, sId }) {
    getExporter(sId, id).abort()
  },

  'export/remove': async function({ id, sId }) {
    const exporter = state(sId).exports.get(id)
    if (!exporter) return
    if (isRunning(exporter)) exporter.abort()
    state(sId).exports.delete(id)
  },

  'export/removeInactive': async function({ sId }) {
    const exports = state(sId).exports
    for (const [id, exporter] of exports) {
      if (!isRunning(exporter)) exports.delete(id)
    }
    return Array.from(exports.values()).map(toTransport)
  },

  'export/retryFailed': async function({ sId }) {
    checkConnection(sId)
    const failed = Array.from(state(sId).exports.values()).filter(isFailed)
    await runAll(sId, failed)
  },

  'export/status': async function({ id, sId }) {
    return getExporter(sId, id).status
  },

  'export/error': async function({ id, sId }) {
    const error: any = getExporter(sId, id).error
    if (!error) return null
    return { message: error.message ?? String(error), name: error.name }
  },

  'export/name': async function({ id, sId }) {
    const exporter = getExporter(sId, id)
    return exporter.table?.name || exporter.queryName || exporter.getFileName()
  },
}
