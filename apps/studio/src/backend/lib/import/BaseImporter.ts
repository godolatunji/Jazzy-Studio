import _ from 'lodash'
import fs from 'fs'
import Import from '@/lib/import'
import { BasicDatabaseClient } from '@/lib/db/clients/BasicDatabaseClient'
import { TableOrView } from '@/lib/db/models'

/** Rows read from a file for the preview grid and for column type detection. */
export const PREVIEW_ROWS = 100

/** Rows sent to the database in a single INSERT statement. */
export const INSERT_BATCH_SIZE = 500

export type ImportRecord = Record<string, any>

export interface FilePreview {
  data: ImportRecord[]
  meta: { fields: string[] }
}

export interface ReadResult {
  aborted: boolean
  error?: string
  rowsImported: number
}

/** Generated header for files that are imported without a header row. */
export function generatedColumnName(index: number): string {
  return `column_${index + 1}`
}

/** Turns array rows (no header row) into objects keyed by generated column names. */
export function arraysToRecords(rows: any[][]): ImportRecord[] {
  return rows.map((row) => {
    const record: ImportRecord = {}
    row.forEach((value, i) => { record[generatedColumnName(i)] = value })
    return record
  })
}

/** Collects the union of keys of the given records, in first-seen order. */
export function collectFields(records: ImportRecord[]): string[] {
  const fields = new Set<string>()
  records.forEach((record) => {
    if (record && typeof record === 'object') {
      Object.keys(record).forEach((key) => fields.add(key))
    }
  })
  return Array.from(fields)
}

/**
 * Nested values (objects and arrays) can't be written to a single column, so
 * they are stored as JSON text. Dates and buffers are left alone so the query
 * builder can format them.
 */
export function flattenValue(value: any): any {
  if (value === undefined) return null
  if (value === null) return null
  if (value instanceof Date || Buffer.isBuffer(value)) return value
  if (typeof value === 'object') return JSON.stringify(value)
  return value
}

export function flattenRecord(record: any): ImportRecord {
  if (record === null || record === undefined) return {}
  if (Array.isArray(record)) {
    return arraysToRecords([record.map(flattenValue)])[0]
  }
  if (typeof record !== 'object') {
    return { value: record }
  }
  return _.mapValues(record, flattenValue)
}

export function errorText(e: any): string {
  if (!e) return 'Unknown error'
  if (typeof e === 'string') return e
  return e.message ?? String(e)
}

/**
 * Shared behaviour for every file importer: option defaults, batching rows
 * into INSERT statements, and passing the import connection through to the
 * database client.
 *
 * The transaction (begin / truncate / commit / rollback) is driven by
 * `BasicDatabaseClient.importFile`, which calls `read()` in between.
 */
export abstract class BaseImporter extends Import {
  rowsImported = 0

  constructor(fileName: string, options: any, connection: BasicDatabaseClient<any>, table: TableOrView = null) {
    super(fileName, BaseImporter.withDefaults(options), connection, table)
  }

  static withDefaults(options: any): any {
    const opts = { ...(options ?? {}) }
    opts.nullableValues = Array.isArray(opts.nullableValues) ? opts.nullableValues : []
    opts.trimWhitespaces = Boolean(opts.trimWhitespaces)
    opts.useHeaders = opts.useHeaders !== false
    opts.importMap = Array.isArray(opts.importMap) ? opts.importMap : []
    return opts
  }

  setOptions(opt: any): void {
    const options = BaseImporter.withDefaults(opt)
    if (options.fileName) this.fileName = options.fileName
    super.setOptions(options)
    if (!this.table && opt?.table) this.table = opt.table
  }

  protected get useHeaders(): boolean {
    return this.options?.useHeaders !== false
  }

  protected fileToRead(fileToImport?: string): string {
    return fileToImport || this.options?.fileName || this.fileName
  }

  /** Options handed to the client's `importLineReadCommand`. */
  protected lineReadOptions(executeOptions: any): any {
    return {
      ...this.importScriptOptions,
      executeOptions: {
        ...(this.importScriptOptions?.executeOptions ?? {}),
        ...(executeOptions ?? {}),
      },
    }
  }

  /** Maps raw file records to table columns and inserts them in batches. */
  protected async insertRecords(records: ImportRecord[], executeOptions: any): Promise<void> {
    if (!records.length) return
    if (!this.table) throw new Error('No target table selected for import')

    const runAsUpsert = Boolean(this.importScriptOptions?.storeValues?.runAsUpsert ?? this.options?.runAsUpsert)

    for (const batch of _.chunk(records, INSERT_BATCH_SIZE)) {
      const { data, table, schema } = this.buildDataObj(batch)
      if (!data.length) continue
      const sql = await this.connection.getImportSQL(data, table, schema, runAsUpsert)
      await this.connection.importLineReadCommand(this.table, sql, this.lineReadOptions(executeOptions))
      this.rowsImported += data.length
    }
  }

  protected beginRead(): void {
    this.rowsImported = 0
  }

  /** Throws when the file can't be read. */
  validateFile(): void {
    const file = this.fileToRead()
    if (!file) throw new Error('No file selected')
    fs.accessSync(file, fs.constants.R_OK)
    if (!fs.statSync(file).isFile()) throw new Error(`Not a file: ${file}`)
  }
}
