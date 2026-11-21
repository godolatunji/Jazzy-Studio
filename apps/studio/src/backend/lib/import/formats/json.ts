import fs from 'fs'
import _ from 'lodash'
import rawLog from '@bksLogger'
import {
  BaseImporter,
  FilePreview,
  ImportRecord,
  PREVIEW_ROWS,
  ReadResult,
  collectFields,
  errorText,
  flattenRecord,
} from '../BaseImporter'

const log = rawLog.scope('import/json')

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text
}

/**
 * Finds the list of records in a parsed JSON document:
 * - a top-level array is used as is;
 * - an object with exactly one array-of-objects property (`{ "rows": [...] }`)
 *   uses that array;
 * - any other object is a single record.
 */
export function extractRecords(parsed: any): any[] {
  if (Array.isArray(parsed)) return parsed
  if (parsed && typeof parsed === 'object') {
    const arrays = Object.values(parsed).filter((v) =>
      Array.isArray(v) && v.length > 0 && v.every((item) => _.isPlainObject(item))
    )
    if (arrays.length === 1) return arrays[0] as any[]
    return [parsed]
  }
  throw new Error('JSON file must contain an array of objects')
}

export default class JsonImporter extends BaseImporter {
  private cache: { file: string, mtimeMs: number, records: ImportRecord[] } = null

  protected async loadRecords(file: string): Promise<ImportRecord[]> {
    const stat = await fs.promises.stat(file)
    if (this.cache && this.cache.file === file && this.cache.mtimeMs === stat.mtimeMs) {
      return this.cache.records
    }
    const text = await fs.promises.readFile(file, 'utf8')
    let parsed: any
    try {
      parsed = JSON.parse(stripBom(text))
    } catch (e) {
      throw new Error(`Invalid JSON: ${errorText(e)}`)
    }
    const records = extractRecords(parsed).map(flattenRecord)
    this.cache = { file, mtimeMs: stat.mtimeMs, records }
    return records
  }

  async getPreview(): Promise<FilePreview> {
    const records = await this.loadRecords(this.fileToRead())
    return {
      data: records.slice(0, PREVIEW_ROWS).map((r) => ({ ...r })),
      meta: { fields: collectFields(records) },
    }
  }

  async read(_options?: any, executeOptions?: any, fileToImport: string = null): Promise<ReadResult> {
    this.beginRead()
    try {
      const records = await this.loadRecords(this.fileToRead(fileToImport))
      await this.insertRecords(records, executeOptions)
      return { aborted: false, rowsImported: this.rowsImported }
    } catch (e) {
      log.error('JSON import failed', e)
      return { aborted: true, error: errorText(e), rowsImported: this.rowsImported }
    } finally {
      this.cache = null
    }
  }
}
