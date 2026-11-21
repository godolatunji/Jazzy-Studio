import fs from 'fs'
import * as XLSX from 'xlsx'
import rawLog from '@bksLogger'
import {
  BaseImporter,
  FilePreview,
  ImportRecord,
  PREVIEW_ROWS,
  ReadResult,
  arraysToRecords,
  collectFields,
  errorText,
  flattenValue,
} from '../BaseImporter'

const log = rawLog.scope('import/xlsx')

export default class XlsxImporter extends BaseImporter {
  private cache: { key: string, records: ImportRecord[], fields: string[] } = null

  private async readBuffer(file: string): Promise<Buffer> {
    return await fs.promises.readFile(file)
  }

  async getSheets(): Promise<string[]> {
    const buffer = await this.readBuffer(this.fileToRead())
    const workbook = XLSX.read(buffer, { type: 'buffer', bookSheets: true })
    return workbook.SheetNames ?? []
  }

  /** Sheet chosen in the import form, or the first sheet of the workbook. */
  protected get selectedSheet(): string | null {
    return this.options?.sheet ?? this.options?.sheetName ?? this.options?.sheetSelected ?? null
  }

  protected async loadSheet(file: string): Promise<{ records: ImportRecord[], fields: string[] }> {
    const stat = await fs.promises.stat(file)
    const key = [file, stat.mtimeMs, this.selectedSheet ?? '', this.useHeaders].join('\u0000')
    if (this.cache?.key === key) return this.cache

    const buffer = await this.readBuffer(file)
    const requested = this.selectedSheet
    const workbook = XLSX.read(buffer, {
      type: 'buffer',
      cellDates: true,
      ...(requested ? { sheets: requested } : {}),
    })
    const sheetName = requested && workbook.SheetNames.includes(requested)
      ? requested
      : workbook.SheetNames[0]
    if (!sheetName) throw new Error('Workbook has no sheets')

    const sheet = workbook.Sheets[sheetName]
    if (!sheet) throw new Error(`Sheet "${sheetName}" not found`)

    let records: ImportRecord[]
    let fields: string[]
    if (this.useHeaders) {
      const headerRow = (XLSX.utils.sheet_to_json<any[]>(sheet, { header: 1, blankrows: false })[0] ?? [])
      records = XLSX.utils.sheet_to_json<ImportRecord>(sheet, { defval: null, raw: true, blankrows: false })
      fields = collectFields(records)
      if (!fields.length) fields = headerRow.map((h) => String(h))
    } else {
      const rows = XLSX.utils.sheet_to_json<any[]>(sheet, { header: 1, defval: null, raw: true, blankrows: false })
      records = arraysToRecords(rows)
      fields = collectFields(records)
    }
    records = records.map((r) => {
      const out: ImportRecord = {}
      Object.keys(r).forEach((k) => { out[k] = flattenValue(r[k]) })
      return out
    })

    this.cache = { key, records, fields }
    return this.cache
  }

  async getPreview(): Promise<FilePreview> {
    const { records, fields } = await this.loadSheet(this.fileToRead())
    return {
      data: records.slice(0, PREVIEW_ROWS).map((r) => ({ ...r })),
      meta: { fields },
    }
  }

  async read(_options?: any, executeOptions?: any, fileToImport: string = null): Promise<ReadResult> {
    this.beginRead()
    try {
      const { records } = await this.loadSheet(this.fileToRead(fileToImport))
      await this.insertRecords(records, executeOptions)
      return { aborted: false, rowsImported: this.rowsImported }
    } catch (e) {
      log.error('Excel import failed', e)
      return { aborted: true, error: errorText(e), rowsImported: this.rowsImported }
    } finally {
      this.cache = null
    }
  }
}
