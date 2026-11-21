import { BeeCursor, TableColumn } from '../../models'
import { SqlAnywhereConnection, SqlAnywherePool } from './SqlAnywhereDriver'

/**
 * Cursor for arbitrary queries. The native driver always fetches a full
 * result set, so the query is executed exactly once on `start()` and the
 * rows are handed out in chunks.
 */
export class SqlAnywhereQueryCursor extends BeeCursor {
  private rows: any[][] = []
  private position = 0
  private columnNames: string[] | null = null
  private conn: SqlAnywhereConnection | null = null

  constructor(private pool: SqlAnywherePool, private query: string, chunkSize: number) {
    super(chunkSize)
  }

  get columns(): TableColumn[] | null {
    if (!this.columnNames) return null
    return this.columnNames.map((columnName) => ({ columnName, dataType: '' }))
  }

  async start(): Promise<void> {
    this.conn = await this.pool.acquire()
    try {
      const results = await this.conn.execBatch(this.query)
      await this.conn.commit()
      // the last row returning result set is the one being exported
      const last = [...results].reverse().find((r) => Array.isArray(r)) as Record<string, any>[] | undefined
      const data = last || []
      this.columnNames = data.length ? Object.keys(data[0]) : []
      this.rows = data.map((row) => Object.values(row))
    } catch (e) {
      try { await this.conn.rollback() } catch { /* ignore */ }
      throw e
    } finally {
      this.pool.release(this.conn)
      this.conn = null
    }
  }

  async read(): Promise<any[][]> {
    const chunk = this.rows.slice(this.position, this.position + this.chunkSize)
    this.position += chunk.length
    return chunk
  }

  async cancel(): Promise<void> {
    this.rows = []
    this.position = 0
  }
}

/**
 * Cursor for whole table exports. Each chunk is fetched with its own
 * `TOP n START AT m` query, so large tables are never held in memory.
 */
export class SqlAnywhereTableCursor extends BeeCursor {
  private offset = 0
  private done = false
  private columnNames: string[] | null = null

  constructor(
    private pool: SqlAnywherePool,
    private buildQuery: (offset: number, limit: number) => string,
    chunkSize: number
  ) {
    super(chunkSize)
  }

  get columns(): TableColumn[] | null {
    if (!this.columnNames) return null
    return this.columnNames.map((columnName) => ({ columnName, dataType: '' }))
  }

  async start(): Promise<void> {
    this.offset = 0
    this.done = false
  }

  async read(): Promise<any[][]> {
    if (this.done) return []
    const sql = this.buildQuery(this.offset, this.chunkSize)
    const result = await this.pool.withConnection(async (conn) => {
      const r = await conn.exec(sql)
      await conn.commit()
      return r
    })
    const data = Array.isArray(result) ? result : []
    if (!this.columnNames && data.length) this.columnNames = Object.keys(data[0])
    this.offset += data.length
    if (data.length < this.chunkSize) this.done = true
    return data.map((row) => Object.values(row))
  }

  async cancel(): Promise<void> {
    this.done = true
  }
}
