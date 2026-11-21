import oracledb from 'oracledb'
import { BeeCursor, TableColumn } from '../../models'
import rawLog from '@bksLogger'

const log = rawLog.scope('oracle-cursor')

export interface OracleCursorOptions {
  /** Supplies the connection the cursor runs on. */
  acquire: () => Promise<oracledb.Connection>
  /** Called once the cursor is finished with the connection. */
  release: (connection: oracledb.Connection) => Promise<void>
  /** Extra execute() options, eg the fetch type handler used for LOBs. */
  executeOptions?: oracledb.ExecuteOptions
}

/**
 * Streams the rows of a single statement using an oracledb ResultSet. Rows
 * are returned as arrays, `chunkSize` at a time. The statement runs exactly
 * once, when `start()` is called.
 */
export class OracleCursor extends BeeCursor {
  private connection: oracledb.Connection | null = null
  private resultSet: oracledb.ResultSet<any[]> | null = null
  private metaData: oracledb.Metadata<any>[] | null = null
  private finished = false
  private closed = false

  constructor(
    private query: string,
    chunkSize: number,
    private options: OracleCursorOptions
  ) {
    super(chunkSize)
  }

  get columns(): TableColumn[] | null {
    if (!this.metaData) return null
    return this.metaData.map((m) => ({
      columnName: m.name,
      dataType: m.dbTypeName ?? '',
    }))
  }

  async start(): Promise<void> {
    this.connection = await this.options.acquire()
    const result = await this.connection.execute<any[]>(this.query, [], {
      ...(this.options.executeOptions ?? {}),
      resultSet: true,
      outFormat: oracledb.OUT_FORMAT_ARRAY,
    })
    this.metaData = result.metaData ?? null
    if (result.resultSet) {
      this.resultSet = result.resultSet
    } else {
      // Not a row-returning statement, there is nothing to stream.
      this.finished = true
    }
  }

  async read(): Promise<any[][]> {
    if (this.finished || !this.resultSet) return []
    const rows = await this.resultSet.getRows(this.chunkSize)
    if (!rows || rows.length === 0) {
      this.finished = true
      return []
    }
    if (rows.length < this.chunkSize) {
      this.finished = true
    }
    return rows
  }

  async cancel(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.finished = true

    if (this.resultSet) {
      try {
        await this.resultSet.close()
      } catch (err) {
        log.warn('Failed to close result set', err)
      }
      this.resultSet = null
    }

    if (this.connection) {
      const connection = this.connection
      this.connection = null
      try {
        await this.options.release(connection)
      } catch (err) {
        log.warn('Failed to release cursor connection', err)
      }
    }
  }
}
