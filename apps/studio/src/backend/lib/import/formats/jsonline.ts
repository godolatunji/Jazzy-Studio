import fs from 'fs'
import readline from 'readline'
import rawLog from '@bksLogger'
import {
  BaseImporter,
  FilePreview,
  INSERT_BATCH_SIZE,
  ImportRecord,
  PREVIEW_ROWS,
  ReadResult,
  collectFields,
  errorText,
  flattenRecord,
} from '../BaseImporter'

const log = rawLog.scope('import/jsonl')

/**
 * Reads a JSON Lines file one record at a time. Blank lines are skipped and
 * a line that isn't valid JSON stops the read with its line number.
 */
async function* readJsonLines(file: string): AsyncGenerator<ImportRecord> {
  const stream = fs.createReadStream(file, { encoding: 'utf8' })
  const lines = readline.createInterface({ input: stream, crlfDelay: Infinity })
  let lineNumber = 0
  try {
    for await (const rawLine of lines) {
      lineNumber++
      const line = lineNumber === 1 ? rawLine.replace(/^\uFEFF/, '') : rawLine
      if (line.trim() === '') continue
      let parsed: any
      try {
        parsed = JSON.parse(line)
      } catch (e) {
        throw new Error(`Line ${lineNumber}: ${errorText(e)}`)
      }
      yield flattenRecord(parsed)
    }
  } finally {
    lines.close()
    stream.destroy()
  }
}

export default class JsonLineImporter extends BaseImporter {
  async getPreview(): Promise<FilePreview> {
    const data: ImportRecord[] = []
    for await (const record of readJsonLines(this.fileToRead())) {
      data.push(record)
      if (data.length >= PREVIEW_ROWS) break
    }
    return { data, meta: { fields: collectFields(data) } }
  }

  async read(_options?: any, executeOptions?: any, fileToImport: string = null): Promise<ReadResult> {
    this.beginRead()
    let batch: ImportRecord[] = []
    try {
      for await (const record of readJsonLines(this.fileToRead(fileToImport))) {
        batch.push(record)
        if (batch.length >= INSERT_BATCH_SIZE) {
          await this.insertRecords(batch, executeOptions)
          batch = []
        }
      }
      await this.insertRecords(batch, executeOptions)
      return { aborted: false, rowsImported: this.rowsImported }
    } catch (e) {
      log.error('JSON Lines import failed', e)
      return { aborted: true, error: errorText(e), rowsImported: this.rowsImported }
    }
  }
}
