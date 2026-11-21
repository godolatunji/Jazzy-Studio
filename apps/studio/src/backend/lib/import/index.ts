import path from 'path'
import { BasicDatabaseClient } from '@/lib/db/clients/BasicDatabaseClient'
import { TableOrView } from '@/lib/db/models'
import { BaseImporter } from './BaseImporter'
import CsvImporter from './formats/csv'
import JsonImporter from './formats/json'
import JsonLineImporter from './formats/jsonline'
import XlsxImporter from './formats/xlsx'

export { BaseImporter, CsvImporter, JsonImporter, JsonLineImporter, XlsxImporter }

type ImporterClass = new (
  fileName: string,
  options: any,
  connection: BasicDatabaseClient<any>,
  table?: TableOrView
) => BaseImporter

const importers: Record<string, ImporterClass> = {
  csv: CsvImporter,
  tsv: CsvImporter,
  txt: CsvImporter,
  json: JsonImporter,
  jsonl: JsonLineImporter,
  ndjson: JsonLineImporter,
  xlsx: XlsxImporter,
  xlsm: XlsxImporter,
  xls: XlsxImporter,
}

export function supportedImportTypes(): string[] {
  return Object.keys(importers)
}

/** Picks the importer for `options.fileType`, falling back to the file extension. */
export function createImporter(options: any, connection: BasicDatabaseClient<any>): BaseImporter {
  const fileName: string = options?.fileName
  if (!fileName) throw new Error('No file selected for import')

  const fileType = String(options.fileType || path.extname(fileName).replace(/^\./, '')).toLowerCase()
  const Importer = importers[fileType]
  if (!Importer) {
    throw new Error(`Unsupported import file type: ${fileType || 'unknown'}`)
  }

  const importer = new Importer(fileName, options, connection, options.table ?? null)
  importer.setOptions(options)
  return importer
}
