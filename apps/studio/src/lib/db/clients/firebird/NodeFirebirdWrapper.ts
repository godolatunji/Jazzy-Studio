/**
 * Promise based wrapper around `node-firebird`.
 *
 * node-firebird is callback based and returns BLOB columns as reader
 * functions. Every query here runs inside an explicit transaction so blobs can
 * be read before that transaction ends: text blobs (sub_type 1) come back as
 * strings and every other blob comes back as a Buffer.
 */
import Firebird from 'node-firebird'

// Wire type codes and constants used below (see node-firebird/lib/wire/const.js)
const SQL_TEXT = 452
const SQL_VARYING = 448
const SQL_BLOB = 520
const BLOB_SUB_TYPE_TEXT = 1
const CHARSET_OCTETS = 1
const STMT_SELECT = 1
const STMT_SELECT_FOR_UPDATE = 12
const STMT_EXEC_PROCEDURE = 8
const OP_CANCEL = 91
const FB_CANCEL_RAISE = 3
const PROTOCOL_VERSION12 = 12

// TPB building blocks
const TPB_VERSION3 = 3
const TPB_WAIT = 6
const TPB_READ = 8
const TPB_WRITE = 9
const TPB_READ_COMMITTED = 15
const TPB_REC_VERSION = 17

/**
 * Read committed, reading the latest committed version of a record instead of
 * waiting for concurrent writers. Uncommitted changes of other transactions
 * are never visible.
 */
export const ISOLATION_READ_COMMITTED: number[] = [TPB_VERSION3, TPB_WRITE, TPB_WAIT, TPB_READ_COMMITTED, TPB_REC_VERSION]
export const ISOLATION_READ_COMMITTED_READ_ONLY: number[] = [TPB_VERSION3, TPB_READ, TPB_WAIT, TPB_READ_COMMITTED, TPB_REC_VERSION]

export type Options = Firebird.Options

/** Column metadata as reported by node-firebird (an XSQLVAR). */
export interface FieldMeta {
  type: number
  subType: number
  scale: number
  length: number
  field: string
  relation: string
  alias: string
  owner?: string
  nullable?: boolean
}

export interface QueryResult {
  /** Rows as objects keyed by column alias, or as arrays when `rowsAsArray` is set */
  rows: any[]
  /** Column metadata, one entry per output column */
  meta: FieldMeta[]
  /** True when the statement returns a result set */
  isSelect: boolean
}

export interface Queryable {
  query(sql: string, params?: any[], rowsAsArray?: boolean): Promise<QueryResult>
}

function withDefaults(options: Options): Options {
  return {
    blobAsText: true,
    lowercase_keys: false,
    ...options,
  }
}

function baseType(type: number): number {
  // the lowest bit flags nullability
  return type & ~1
}

export function isBinaryField(meta: FieldMeta): boolean {
  const type = baseType(meta.type)
  if (type === SQL_BLOB) return meta.subType !== BLOB_SUB_TYPE_TEXT
  if (type === SQL_TEXT || type === SQL_VARYING) return meta.subType === CHARSET_OCTETS
  return false
}

function readBinaryBlob(reader: any, tx: any): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    reader(tx, (err: any, _name: string, emitter: any) => {
      if (err) {
        reject(err)
        return
      }
      const chunks: Buffer[] = []
      emitter.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)))
      emitter.on('end', () => resolve(Buffer.concat(chunks)))
      emitter.on('error', reject)
    })
  })
}

async function readTextBlob(reader: any, tx: any): Promise<string> {
  const result = await reader(tx)
  return result?.value ?? ''
}

/**
 * Replace every blob reader in `rows` with its value. Blobs are read one at a
 * time because they share the connection's request queue.
 */
async function resolveBlobs(rows: any[], meta: FieldMeta[], tx: any, rowsAsArray: boolean): Promise<void> {
  const blobColumns = meta
    .map((m, index) => ({ m, index }))
    .filter(({ m }) => baseType(m.type) === SQL_BLOB)
  if (!blobColumns.length) return

  for (const row of rows) {
    for (const { m, index } of blobColumns) {
      const key = rowsAsArray ? index : m.alias
      const value = row[key]
      if (typeof value !== 'function') continue
      if (m.subType === BLOB_SUB_TYPE_TEXT) {
        // node-firebird reads text blobs itself only when it fetches all rows
        // and blobAsText is on; anything still a reader is read here.
        row[key] = value.length <= 1 ? await readTextBlob(value, tx) : (await readBinaryBlob(value, tx)).toString('utf8')
      } else {
        row[key] = await readBinaryBlob(value, tx)
      }
    }
  }
}

function toPromise<T = void>(fn: (cb: (err: any, result?: T) => void) => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    fn((err, result) => (err ? reject(err) : resolve(result)))
  })
}

/** Statement handle for row-by-row reads */
export class Cursor {
  private finished = false
  private closed = false

  constructor(
    private statement: any,
    private transaction: Transaction,
    public readonly meta: FieldMeta[],
    private pendingRows: any[],
    isSelect: boolean
  ) {
    this.finished = !isSelect
  }

  get done() {
    return this.finished && this.pendingRows.length === 0
  }

  /** Fetch up to `count` rows as arrays. Returns an empty array once exhausted. */
  async fetch(count: number): Promise<any[][]> {
    const result: any[][] = []
    while (result.length < count) {
      if (this.pendingRows.length) {
        result.push(...this.pendingRows.splice(0, count - result.length))
        continue
      }
      if (this.finished || this.closed) break
      const ret: any = await toPromise((cb) => this.statement.fetch(this.transaction.raw, count, cb))
      const rows = ret?.data ?? []
      await resolveBlobs(rows, this.meta, this.transaction.raw, true)
      this.pendingRows.push(...rows)
      if (ret?.fetched || !rows.length) this.finished = true
    }
    return result
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.finished = true
    this.pendingRows = []
    await new Promise<void>((resolve) => {
      try {
        this.statement.release(() => resolve())
      } catch {
        resolve()
      }
    })
  }
}

export class Transaction implements Queryable {
  private finished = false

  constructor(public readonly raw: any, public readonly connection: Connection) {}

  get isFinished() {
    return this.finished
  }

  private prepare(sql: string): Promise<any> {
    return toPromise((cb) => this.raw.newStatement(sql, cb))
  }

  async query(sql: string, params: any[] = [], rowsAsArray = false): Promise<QueryResult> {
    const { rows, meta, isSelect } = await new Promise<QueryResult>((resolve, reject) => {
      this.raw.execute(
        sql,
        params,
        (err: any, result: any, meta: FieldMeta[], isSelect: boolean) => {
          if (err) {
            reject(err)
            return
          }
          let rows: any[] = []
          if (Array.isArray(result)) {
            rows = result
          } else if (result) {
            // EXECUTE PROCEDURE returns a single row
            rows = [result]
          }
          resolve({ rows, meta: meta || [], isSelect: !!isSelect || rows.length > 0 })
        },
        { asObject: !rowsAsArray }
      )
    })
    await resolveBlobs(rows, meta, this.raw, rowsAsArray)
    return { rows, meta, isSelect }
  }

  /** Execute `sql` and return a cursor that fetches its rows on demand (rows as arrays). */
  async openCursor(sql: string, params: any[] = []): Promise<Cursor> {
    const statement = await this.prepare(sql)
    let ret: any
    try {
      ret = await toPromise((cb) => statement.execute(this.raw, params, cb, { asObject: false }))
    } catch (err) {
      statement.release()
      throw err
    }
    const meta: FieldMeta[] = statement.output || []
    const isSelect = statement.type === STMT_SELECT || statement.type === STMT_SELECT_FOR_UPDATE
    const pending: any[] = []
    if (statement.type === STMT_EXEC_PROCEDURE && ret?.data?.length) {
      pending.push(...ret.data)
      await resolveBlobs(pending, meta, this.raw, true)
    }
    return new Cursor(statement, this, meta, pending, isSelect)
  }

  async commit(): Promise<void> {
    if (this.finished) return
    this.finished = true
    await toPromise((cb) => this.raw.commit(cb))
  }

  async rollback(): Promise<void> {
    if (this.finished) return
    this.finished = true
    await toPromise((cb) => this.raw.rollback(cb))
  }

  async commitRetaining(): Promise<void> {
    await toPromise((cb) => this.raw.commitRetaining(cb))
  }

  async rollbackRetaining(): Promise<void> {
    await toPromise((cb) => this.raw.rollbackRetaining(cb))
  }
}

export class Connection implements Queryable {
  /** Set when the connection belongs to a Pool */
  pool: Pool | null = null

  constructor(public readonly db: Firebird.Database) {}

  static async attach(options: Options): Promise<Connection> {
    const db = await toPromise<Firebird.Database>((cb) => Firebird.attach(withDefaults(options), cb))
    return new Connection(db)
  }

  get isClosed(): boolean {
    const raw = (this.db as any)?.connection
    return !raw || !!raw._isClosed || !!raw._isDetach
  }

  async transaction(isolation: number[] = ISOLATION_READ_COMMITTED): Promise<Transaction> {
    const raw = await toPromise<any>((cb) => this.db.transaction(isolation, cb))
    return new Transaction(raw, this)
  }

  /** Run a single statement in its own transaction (autocommit). */
  async query(sql: string, params: any[] = [], rowsAsArray = false): Promise<QueryResult> {
    const tx = await this.transaction()
    try {
      const result = await tx.query(sql, params, rowsAsArray)
      await tx.commit()
      return result
    } catch (err) {
      try {
        await tx.rollback()
      } catch {
        // the original error matters more
      }
      throw err
    }
  }

  /**
   * Ask the server to abort the request currently running on this
   * connection (wire protocol 12+). The running request fails with a
   * cancellation error.
   */
  cancel(): boolean {
    const raw = (this.db as any)?.connection
    const socket = raw?._socket
    if (!socket || this.isClosed) return false
    if ((raw.accept?.protocolVersion ?? 0) < PROTOCOL_VERSION12) return false
    const packet = Buffer.alloc(8)
    packet.writeInt32BE(OP_CANCEL, 0)
    packet.writeInt32BE(FB_CANCEL_RAISE, 4)
    socket.write(packet)
    return true
  }

  /** Give the connection back to its pool, or detach it when it has none. */
  async release(): Promise<void> {
    if (this.pool) {
      this.pool.release(this)
    } else {
      await this.detach()
    }
  }

  async detach(): Promise<void> {
    if (this.isClosed) return
    await new Promise<void>((resolve, reject) => {
      this.db.detach((err: any) => (err ? reject(err) : resolve()))
    })
  }
}

/** A small connection pool. Connections are attached lazily up to `max`. */
export class Pool implements Queryable {
  private idle: Connection[] = []
  private all = new Set<Connection>()
  private waiting: { resolve: (c: Connection) => void, reject: (e: any) => void }[] = []
  private attaching = 0
  private destroyed = false

  constructor(public readonly max: number, public readonly options: Options) {}

  get size() {
    return this.all.size
  }

  async getConnection(): Promise<Connection> {
    if (this.destroyed) throw new Error('Connection pool has been closed')

    while (this.idle.length) {
      const conn = this.idle.pop()
      if (!conn.isClosed) return conn
      this.all.delete(conn)
    }

    if (this.all.size + this.attaching < this.max) {
      this.attaching++
      try {
        const conn = await Connection.attach(this.options)
        conn.pool = this
        this.all.add(conn)
        return conn
      } finally {
        this.attaching--
      }
    }

    return new Promise<Connection>((resolve, reject) => {
      this.waiting.push({ resolve, reject })
    })
  }

  release(conn: Connection) {
    if (!this.all.has(conn)) return
    if (this.destroyed || conn.isClosed) {
      this.all.delete(conn)
      if (!this.destroyed) void this.serveWaiting()
      return
    }
    const waiter = this.waiting.shift()
    if (waiter) {
      waiter.resolve(conn)
    } else {
      this.idle.push(conn)
    }
  }

  /** Remove a broken connection from the pool and detach it */
  async discard(conn: Connection) {
    this.all.delete(conn)
    this.idle = this.idle.filter((c) => c !== conn)
    try {
      await conn.detach()
    } catch {
      // already gone
    }
    void this.serveWaiting()
  }

  private async serveWaiting() {
    const waiter = this.waiting.shift()
    if (!waiter) return
    try {
      waiter.resolve(await this.getConnection())
    } catch (err) {
      waiter.reject(err)
    }
  }

  async query(sql: string, params: any[] = [], rowsAsArray = false): Promise<QueryResult> {
    const conn = await this.getConnection()
    try {
      return await conn.query(sql, params, rowsAsArray)
    } finally {
      this.release(conn)
    }
  }

  async destroy(): Promise<void> {
    this.destroyed = true
    const err = new Error('Connection pool has been closed')
    this.waiting.splice(0).forEach((w) => w.reject(err))
    const conns = [...this.all]
    this.all.clear()
    this.idle = []
    await Promise.all(conns.map(async (c) => {
      try {
        await c.detach()
      } catch {
        // ignore errors while shutting down
      }
    }))
  }
}

/** Create a new database file and detach from it. */
export async function createDatabase(options: Options): Promise<void> {
  const db = await toPromise<Firebird.Database>((cb) => Firebird.create(withDefaults(options), cb))
  await new Promise<void>((resolve, reject) => {
    db.detach((err: any) => (err ? reject(err) : resolve()))
  })
}
