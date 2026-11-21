import fs from 'fs'
import Papa from 'papaparse'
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
} from '../BaseImporter'

const log = rawLog.scope('import/csv')

/** Bytes handed to PapaParse per chunk while importing. */
const CSV_CHUNK_BYTES = 1024 * 1024

/**
 * The import form sends control characters as typed escape sequences
 * (`\n`, `\r\n`, `\t`). PapaParse needs the real characters.
 */
export function unescapeControl(value: string | null | undefined): string {
  if (value === null || value === undefined) return ''
  return String(value)
    .replace(/\\r/g, '\r')
    .replace(/\\n/g, '\n')
    .replace(/\\t/g, '\t')
}

export default class CsvImporter extends BaseImporter {
  allowChangeSettings(): boolean {
    return true
  }

  autodetectedSettings() {
    return {
      columnDelimeter: true,
      quoteCharacter: false,
      escapeCharacter: false,
      newlineCharacter: true,
    }
  }

  getImporterOptions({ isPreview = false }: { isPreview?: boolean } = {}): Papa.ParseConfig {
    const opts = this.options ?? {}
    const quoteChar = opts.quoteCharacter || '"'
    const newline = unescapeControl(opts.newlineCharacter)
    const config: Papa.ParseConfig = {
      header: opts.useHeaders !== false,
      skipEmptyLines: 'greedy',
      dynamicTyping: false,
      delimiter: unescapeControl(opts.columnDelimeter),
      quoteChar,
      escapeChar: opts.escapeCharacter || quoteChar,
      transformHeader: (h: string) => h.trim(),
    }
    if (['\n', '\r', '\r\n'].includes(newline)) {
      config.newline = newline as Papa.ParseConfig['newline']
    }
    if (isPreview) {
      config.preview = PREVIEW_ROWS
    }
    return config
  }

  private toRecords(data: any[], header: boolean): ImportRecord[] {
    if (header) return data as ImportRecord[]
    return arraysToRecords(data as any[][])
  }

  async getPreview(): Promise<FilePreview> {
    const config = this.getImporterOptions({ isPreview: true })
    const file = this.fileToRead()
    return await new Promise<FilePreview>((resolve, reject) => {
      Papa.parse(fs.createReadStream(file) as any, {
        ...config,
        complete: (results: Papa.ParseResult<any>) => {
          const data = this.toRecords(results?.data ?? [], Boolean(config.header))
          const fields = config.header && results?.meta?.fields?.length
            ? results.meta.fields
            : collectFields(data)
          resolve({ data, meta: { fields } })
        },
        error: (err: Error) => reject(err),
      } as any)
    })
  }

  /**
   * Streams the file through PapaParse and inserts each chunk before asking
   * for the next one. Any parse error stops the import, so the surrounding
   * transaction is rolled back.
   */
  async read(options?: any, executeOptions?: any, fileToImport: string = null): Promise<ReadResult> {
    this.beginRead()
    const config: Papa.ParseConfig = options ?? this.getImporterOptions({ isPreview: false })
    const header = Boolean(config.header)
    const file = this.fileToRead(fileToImport)

    return await new Promise<ReadResult>((resolve, reject) => {
      const errors = new Set<string>()
      let failure: string = null
      let settled = false
      const stream: any = fs.createReadStream(file)

      const finish = (aborted: boolean) => {
        if (settled) return
        settled = true
        if (stream && typeof stream.destroy === 'function') {
          try { stream.destroy() } catch { /* already closed */ }
        }
        const messages = failure ? [failure, ...errors] : Array.from(errors)
        const error = messages.length ? Array.from(new Set(messages)).join('\n') : undefined
        resolve({
          aborted: aborted || messages.length > 0,
          error,
          rowsImported: this.rowsImported,
        })
      }

      Papa.parse(stream, {
        ...config,
        preview: 0,
        chunkSize: CSV_CHUNK_BYTES,
        chunk: async (results: Papa.ParseResult<any>, parser: Papa.Parser) => {
          parser.pause()
          if (settled) return
          try {
            if (results.errors?.length) {
              results.errors.forEach((e) => errors.add(errorText(e)))
              parser.abort()
              finish(true)
              return
            }
            await this.insertRecords(this.toRecords(results.data ?? [], header), executeOptions)
            parser.resume()
          } catch (e) {
            log.error('CSV import failed', e)
            failure = errorText(e)
            parser.abort()
            finish(true)
          }
        },
        complete: (results: Papa.ParseResult<any>) => {
          finish(Boolean(results?.meta?.aborted))
        },
        error: (err: Error) => {
          if (settled) return
          settled = true
          reject(err)
        },
      } as any)
    })
  }
}
