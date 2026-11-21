// Promise wrapper and a tiny connection pool around the callback based
// `sqlanywhere` native driver.
//
// The native driver runs one statement at a time per connection and never
// auto-commits, so every connection here owns a serial queue and the pool
// hands whole connections out to callers.
import rawLog from '@bksLogger'

const log = rawLog.scope('sqlanywhere-driver')

type Callback<T = any> = (err: Error | null, result?: T) => void

export interface NativeStatement {
  exec(params: any[], cb: Callback): void
  getMoreResults(cb: Callback): void
  drop(cb: Callback<void>): void
}

export interface NativeConnection {
  connect(params: Record<string, any> | string, cb: Callback<void>): void
  disconnect(cb: Callback<void>): void
  exec(sql: string, params: any[], cb: Callback): void
  prepare(sql: string, cb: Callback<NativeStatement>): void
  commit(cb: Callback<void>): void
  rollback(cb: Callback<void>): void
  connected(): boolean
}

export interface NativeDriver {
  createConnection(): NativeConnection
}

let cachedDriver: NativeDriver | null = null

/**
 * Loads the native module lazily, so a missing binary only breaks SQL
 * Anywhere connections and not the module graph that imports this file.
 */
export async function loadDriver(): Promise<NativeDriver> {
  if (cachedDriver) return cachedDriver
  const mod: any = await import('sqlanywhere')
  const driver = (mod?.createConnection ? mod : mod?.default) as NativeDriver
  if (!driver?.createConnection) {
    throw new Error('The SQL Anywhere driver could not be loaded')
  }
  cachedDriver = driver
  return driver
}

function promisify<T>(fn: (cb: Callback<T>) => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    try {
      fn((err, result) => err ? reject(err) : resolve(result))
    } catch (e) {
      reject(e)
    }
  })
}

/**
 * A raw statement result: an array of row objects for statements that return
 * rows, a number of affected rows for DML, or undefined for everything else.
 */
export type RawStatementResult = Record<string, any>[] | number | undefined

export class SqlAnywhereConnection {
  /** SQL Anywhere connection number, used to cancel running requests */
  connectionNumber: number | null = null
  broken = false
  private queue: Promise<any> = Promise.resolve()

  private constructor(private native: NativeConnection, readonly params: Record<string, any>) {}

  static async open(driver: NativeDriver, params: Record<string, any>): Promise<SqlAnywhereConnection> {
    const native = driver.createConnection()
    await promisify<void>((cb) => native.connect(params, cb))
    const conn = new SqlAnywhereConnection(native, params)
    try {
      const rows = await conn.exec(`SELECT CONNECTION_PROPERTY('Number') AS conn_number`)
      if (Array.isArray(rows) && rows[0]) {
        conn.connectionNumber = Number(rows[0].conn_number)
      }
      await conn.commit()
    } catch (e) {
      log.warn('Unable to read the connection number', e)
    }
    return conn
  }

  get isConnected(): boolean {
    try {
      return !this.broken && this.native.connected()
    } catch {
      return false
    }
  }

  /** Runs `fn` after every previously queued operation on this connection */
  serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn)
    this.queue = run.catch(() => undefined)
    return run
  }

  exec(sql: string, params: any[] = []): Promise<RawStatementResult> {
    return this.serial(() => promisify<RawStatementResult>((cb) => this.native.exec(sql, params, cb)))
  }

  /**
   * Executes a batch and collects every result set it produces. Used for
   * blocks the statement splitter can't safely break apart.
   */
  execBatch(sql: string, params: any[] = []): Promise<RawStatementResult[]> {
    return this.serial(async () => {
      const stmt = await promisify<NativeStatement>((cb) => this.native.prepare(sql, cb))
      const results: RawStatementResult[] = []
      try {
        let result = await promisify<RawStatementResult>((cb) => stmt.exec(params, cb))
        results.push(result)
        // a safety cap; the driver returns undefined after the last result set
        for (let i = 0; i < 1000; i++) {
          result = await promisify<RawStatementResult>((cb) => stmt.getMoreResults(cb))
          if (result === undefined) break
          results.push(result)
        }
      } finally {
        try {
          await promisify<void>((cb) => stmt.drop(cb))
        } catch (e) {
          log.warn('Failed to drop statement', e)
        }
      }
      return results
    })
  }

  commit(): Promise<void> {
    return this.serial(() => promisify<void>((cb) => this.native.commit(cb)))
  }

  rollback(): Promise<void> {
    return this.serial(() => promisify<void>((cb) => this.native.rollback(cb)))
  }

  async close(): Promise<void> {
    try {
      if (this.native.connected()) {
        await promisify<void>((cb) => this.native.disconnect(cb))
      }
    } catch (e) {
      log.warn('Error while disconnecting', e)
    }
  }
}

export class SqlAnywherePool {
  private idle: SqlAnywhereConnection[] = []
  private all = new Set<SqlAnywhereConnection>()
  private waiting: ((c: SqlAnywhereConnection) => void)[] = []
  private pending = 0
  private closed = false

  constructor(
    private driver: NativeDriver,
    private params: Record<string, any>,
    private max: number
  ) {}

  get size() {
    return this.all.size
  }

  /** Opens the first connection, so bad credentials fail at connect time */
  async init(): Promise<void> {
    const conn = await SqlAnywhereConnection.open(this.driver, this.params)
    this.all.add(conn)
    this.idle.push(conn)
  }

  /** Opens a connection outside of the pool (used to cancel requests) */
  openDetached(): Promise<SqlAnywhereConnection> {
    return SqlAnywhereConnection.open(this.driver, this.params)
  }

  async acquire(): Promise<SqlAnywhereConnection> {
    if (this.closed) throw new Error('Connection pool is closed')
    while (this.idle.length) {
      const conn = this.idle.pop()
      if (conn.isConnected) return conn
      this.all.delete(conn)
      await conn.close()
    }
    if (this.all.size + this.pending < this.max) {
      this.pending++
      try {
        const conn = await SqlAnywhereConnection.open(this.driver, this.params)
        this.all.add(conn)
        return conn
      } finally {
        this.pending--
      }
    }
    return await new Promise<SqlAnywhereConnection>((resolve) => this.waiting.push(resolve))
  }

  release(conn: SqlAnywhereConnection) {
    if (!conn) return
    if (this.closed || !conn.isConnected) {
      this.all.delete(conn)
      conn.close()
      // let a waiter open a fresh connection instead
      const waiter = this.waiting.shift()
      if (waiter && !this.closed) {
        this.acquire().then(waiter).catch((e) => log.error('Unable to open connection', e))
      }
      return
    }
    const waiter = this.waiting.shift()
    if (waiter) {
      waiter(conn)
    } else {
      this.idle.push(conn)
    }
  }

  async withConnection<T>(fn: (c: SqlAnywhereConnection) => Promise<T>): Promise<T> {
    const conn = await this.acquire()
    try {
      return await fn(conn)
    } finally {
      this.release(conn)
    }
  }

  async end(): Promise<void> {
    this.closed = true
    const conns = [...this.all]
    this.all.clear()
    this.idle = []
    await Promise.all(conns.map((c) => c.close()))
  }
}
