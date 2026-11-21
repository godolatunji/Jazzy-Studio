import BksConfig from '@/common/bksConfig'
import { ConnectOptions, DatabaseConnector } from '../DatabaseConnector'
import { loadDriver, SqlAnywherePool } from './SqlAnywhereDriver'
import { IDbConnectionServerConfig } from '../../types'

const DEFAULT_MAX_CONNECTIONS = 4

/**
 * Builds the SQL Anywhere connection parameters from the saved connection.
 * Server mode connects over TCP/IP to a running server; file mode starts
 * (or attaches to) a local database file.
 */
export function buildConnectionParams(config: IDbConnectionServerConfig, database?: string): Record<string, any> {
  const options = config.sqlAnywhereOptions || { mode: 'server' }
  const params: Record<string, any> = {}

  if (config.user) params.UserID = config.user
  if (config.password) params.Password = config.password
  if (options.serverName) params.ServerName = options.serverName
  if (database) params.DatabaseName = database

  if (options.mode === 'file') {
    if (!options.databaseFile) {
      throw new Error('A database file is required for file connections')
    }
    params.DatabaseFile = options.databaseFile
    params.AutoStart = 'YES'
  } else {
    const usingTunnel = !!config.ssh && !!config.localPort
    const host = usingTunnel ? (config.localHost || '127.0.0.1') : config.host
    const port = usingTunnel ? config.localPort : config.port
    if (host) {
      params.Host = port ? `${host}:${port}` : host
    }
  }

  return params
}

export class SqlAnywhereConnector extends DatabaseConnector<SqlAnywherePool> {
  pool: SqlAnywherePool | null = null

  protected async doConnect(_options: ConnectOptions): Promise<void> {
    const driver = await loadDriver()
    const params = buildConnectionParams(this.server.config, this.database?.database)
    const max = BksConfig.db?.sqlanywhere?.maxConnections || DEFAULT_MAX_CONNECTIONS
    const pool = new SqlAnywherePool(driver, params, max)
    await pool.init()
    this.pool = pool
  }

  protected async doDisconnect(): Promise<void> {
    await this.pool?.end()
    this.pool = null
  }

  protected async doGetClient(): Promise<SqlAnywherePool> {
    if (!this.pool) throw new Error('Not connected to SQL Anywhere')
    return this.pool
  }

  protected isConnectionLostError(err: any): boolean {
    // -101 not connected, -308 connection terminated, -832 connection error
    const code = Number(err?.code ?? NaN)
    if ([-101, -308, -832].includes(code)) return true
    return /connection (was )?terminated|not connected to a database/i.test(String(err?.message ?? ''))
  }
}
