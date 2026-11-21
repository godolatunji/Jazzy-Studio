import fs from 'fs'
import oracledb from 'oracledb'
import knexlib from 'knex'
import _ from 'lodash'
import rawLog from '@bksLogger'
import BksConfig from '@/common/bksConfig'
import Client_Oracledb from '@shared/lib/knex-oracledb'
import { OracleData } from '@shared/lib/dialects/oracle'
import { OracleChangeBuilder } from '@shared/lib/sql/change_builder/OracleChangeBuilder'
import { ForeignKeyRow, TableKey } from '@shared/lib/dialects/models'
import { joinFilters } from '@/common/utils'
import { IdentifyResult } from 'sql-query-identifier/lib/defines'
import {
  BasicDatabaseClient,
  ExecutionContext,
  QueryLogOptions,
} from './BasicDatabaseClient'
import {
  BksField,
  CancelableQuery,
  DatabaseEntity,
  DatabaseFilterOptions,
  ExtendedTableColumn,
  FilterOptions,
  ImportFuncOptions,
  NgQueryResult,
  OrderBy,
  PrimaryKeyColumn,
  Routine,
  SchemaFilterOptions,
  StreamResults,
  SupportedFeatures,
  TableChanges,
  TableColumn,
  TableFilter,
  TableIndex,
  TableOrView,
  TableProperties,
  TableResult,
  TableTrigger,
  TableUpdateResult,
} from '../models'
import { DatabaseElement, IDbConnectionDatabase, IDbConnectionServerConfig } from '../types'
import { IDbConnectionServer } from '../backendTypes'
import {
  buildDeleteQueries,
  buildInsertQuery,
  buildSchemaFilter,
  buildSelectQueriesFromUpdates,
  buildUpdateQueries,
  errorMessages,
} from './utils'
import { GenericBinaryTranscoder } from '../serialization/transcoders'
import { OracleCursor } from './oracle/OracleCursor'

const log = rawLog.scope('oracle')

const D = OracleData

const knex = knexlib({ client: Client_Oracledb as any })

const OracleContext = {
  getExecutionContext(): ExecutionContext {
    return null
  },
  logQuery(_query: string, _options: QueryLogOptions, _context: ExecutionContext): Promise<number | string> {
    return null
  },
}

const BINARY_TYPE_NAMES = ['RAW', 'LONG RAW', 'BLOB', 'BFILE']

// Types whose length is meaningful when describing a column.
const CHAR_LENGTH_TYPES = ['VARCHAR2', 'NVARCHAR2', 'CHAR', 'NCHAR', 'VARCHAR']
const BYTE_LENGTH_TYPES = ['RAW']

// Schemas owned by Oracle itself, used to keep the sidebar readable on
// databases older than 12c where ALL_USERS.ORACLE_MAINTAINED doesn't exist.
const LEGACY_SYSTEM_SCHEMAS = [
  'ANONYMOUS', 'APEX_PUBLIC_USER', 'APPQOSSYS', 'AUDSYS', 'CTXSYS', 'DBSFWUSER', 'DBSNMP',
  'DIP', 'DVF', 'DVSYS', 'EXFSYS', 'FLOWS_FILES', 'GGSYS', 'GSMADMIN_INTERNAL', 'GSMCATUSER',
  'GSMUSER', 'LBACSYS', 'MDDATA', 'MDSYS', 'MGMT_VIEW', 'OJVMSYS', 'OLAPSYS', 'ORACLE_OCM',
  'ORDDATA', 'ORDPLUGINS', 'ORDSYS', 'OUTLN', 'OWBSYS', 'OWBSYS_AUDIT', 'REMOTE_SCHEDULER_AGENT',
  'SI_INFORMTN_SCHEMA', 'SPATIAL_CSW_ADMIN_USR', 'SPATIAL_WFS_ADMIN_USR', 'SYS', 'SYS$UMF',
  'SYSBACKUP', 'SYSDG', 'SYSKM', 'SYSRAC', 'SYSTEM', 'WMSYS', 'XDB', 'XS$NULL',
]

const PLSQL_BLOCK = /^\s*(BEGIN|DECLARE)\b/i
const PLSQL_CREATE = /^\s*CREATE\s+(OR\s+REPLACE\s+)?((NON)?EDITIONABLE\s+)?(PROCEDURE|FUNCTION|PACKAGE|TRIGGER|TYPE|LIBRARY|JAVA)\b/i

/**
 * Oracle rejects a trailing semicolon on plain SQL statements, but PL/SQL
 * blocks need the semicolon after their final END. A lone `/` line (the
 * SQL*Plus block terminator) is dropped as well.
 */
export function prepareOracleStatement(text: string): string {
  let sql = (text ?? '').trim().replace(/\n\s*\/\s*$/, '').trim()
  if (PLSQL_BLOCK.test(sql) || PLSQL_CREATE.test(sql)) {
    return sql
  }
  while (sql.endsWith(';')) {
    sql = sql.slice(0, -1).trimEnd()
  }
  return sql
}

/** Reads a LOB as text or bytes so result rows never hold driver Lob handles. */
function fetchTypeHandler(metadata: oracledb.Metadata<any>): oracledb.FetchTypeResponse | undefined {
  const type = metadata.dbType
  if (type === oracledb.DB_TYPE_CLOB || type === oracledb.DB_TYPE_NCLOB) {
    return { type: oracledb.STRING }
  }
  if (type === oracledb.DB_TYPE_BLOB) {
    return { type: oracledb.BUFFER }
  }
  return undefined
}

// ---------------------------------------------------------------------------
// Process-wide Oracle client state.
//
// Thick mode is enabled by calling initOracleClient(), which can only happen
// once per process and can't be undone, so its arguments are remembered here.
// ---------------------------------------------------------------------------

interface OracleProcessState {
  initialized: boolean
  libDir?: string
  configDir?: string
}

let oracleState: OracleProcessState = { initialized: false }

/** Unit tests only: forget that the Oracle client was initialized. */
export function _resetOracleStateForTesting() {
  oracleState = { initialized: false }
}

const RESTART_MESSAGE = 'Please restart Jazzy Studio for the new setting to take effect.'

function prepareOracleClient(config: IDbConnectionServerConfig) {
  const libDir = config.instantClientLocation || undefined
  const configDir = config.oracleConfigLocation || undefined

  if (libDir && !fs.existsSync(libDir)) {
    throw new Error(`Oracle Instant Client directory does not exist: ${libDir}`)
  }

  if (configDir && !fs.existsSync(configDir)) {
    throw new Error(`Oracle configuration directory does not exist: ${configDir}`)
  }

  if (oracleState.initialized) {
    if (configDir && configDir !== oracleState.configDir) {
      throw new Error(`The Oracle configuration directory changed to ${configDir} after the Oracle client was initialized with ${oracleState.configDir || 'no configuration directory'}. ${RESTART_MESSAGE}`)
    }
    if (libDir && oracleState.libDir && libDir !== oracleState.libDir) {
      throw new Error(`The Oracle Instant Client directory changed to ${libDir} after the Oracle client was initialized with ${oracleState.libDir}. ${RESTART_MESSAGE}`)
    }
    return
  }

  // No Instant Client: thin mode, which needs no global setup.
  if (!libDir) return

  // Mark as initialized before calling, a failed initOracleClient can't be retried.
  oracleState = { initialized: true, libDir, configDir }
  try {
    oracledb.initOracleClient(configDir ? { libDir, configDir } : { libDir })
  } catch (err) {
    throw new Error(`Failed to initialize Oracle client: ${err?.message ?? String(err)}`)
  }
}

const PRIVILEGE_NAMES = ['SYSDBA', 'SYSOPER', 'SYSASM', 'SYSBACKUP', 'SYSDG', 'SYSKM', 'SYSRAC']

function resolvePrivilege(raw: unknown): number | undefined {
  if (raw === null || raw === undefined || raw === '') return undefined
  const name = String(raw).trim().toUpperCase()
  const value = PRIVILEGE_NAMES.includes(name) ? (oracledb as any)[name] : undefined
  if (value === undefined || value === null) {
    throw new Error(`Unknown Oracle role: ${raw}`)
  }
  return value
}

type OracleResult = {
  rows: any[]
  columns: oracledb.Metadata<any>[]
  arrayMode: boolean
  rowsAffected: number
}

interface OracleExecuteOptions {
  connection?: oracledb.Connection
  tabId?: number
  autoCommit?: boolean
  arrayMode?: boolean
  binds?: oracledb.BindParameters
  /** Internal: lets query() see the connection so it can be cancelled. */
  onConnection?: (connection: oracledb.Connection) => void
  isCanceled?: () => boolean
  [key: string]: any
}

interface StandaloneConfig {
  user?: string
  password?: string
  connectString: string
  privilege: number
}

export class OracleClient extends BasicDatabaseClient<OracleResult, oracledb.Connection> {
  pool: oracledb.Pool | null = null
  transcoders = [GenericBinaryTranscoder]
  private privilege: number | undefined
  private standaloneConfig: StandaloneConfig | null = null
  private heterogeneousCredentials: { user?: string, password?: string, privilege: number } | null = null
  private banner = 'Oracle'
  private majorVersion: number | null = null
  private currentSchema: string | null = null

  constructor(server: IDbConnectionServer, database: IDbConnectionDatabase) {
    super(knex, OracleContext, server, database)
    this.dialect = 'oracle'
    this.readOnlyMode = server?.config?.readOnlyMode || false
    this.createUpsertFunc = this.createUpsertSQL.bind(this)
  }

  // Connection *****************************************************************

  async connect(signal?: AbortSignal): Promise<void> {
    // Handles the in-progress flag and the SSH tunnel.
    await super.connect(signal)

    const config = this.server.config
    try {
      this.privilege = resolvePrivilege(config.options?.privilege)
      prepareOracleClient(config)
      await this.createPool()
      await this.loadSessionInfo()
    } catch (err) {
      log.error('Oracle connection failed', err)
      await this.closePool()
      try {
        await this.connector.disconnect()
      } catch (_e) {
        // the original error is more useful
      }
      throw err
    }
  }

  async disconnect(): Promise<void> {
    for (const tabId of Array.from(this.reservedConnections.keys())) {
      await this.releaseConnection(tabId)
    }
    await this.closePool()
    await super.disconnect()
  }

  private async closePool() {
    const pool = this.pool
    this.pool = null
    this.standaloneConfig = null
    this.heterogeneousCredentials = null
    if (pool && typeof pool.close === 'function') {
      try {
        await pool.close(0)
      } catch (err) {
        log.warn('Failed to close Oracle pool', err)
      }
    }
  }

  private buildConnectString(): string {
    const config = this.server.config
    const options = config.options || {}
    if (options.connectionMethod === 'connectionString') {
      return options.connectionString
    }
    const tunnelled = !!this.server.sshTunnel
    const host = tunnelled ? config.localHost : config.host
    const port = tunnelled ? config.localPort : config.port
    const service = config.serviceName ? `/${config.serviceName}` : ''
    const address = `${host}${port ? `:${port}` : ''}${service}`
    return config.ssl ? `tcps://${address}` : address
  }

  private async createPool() {
    const config = this.server.config
    const connectString = this.buildConnectString()
    const credentials: { user?: string, password?: string } = {}
    if (config.user) credentials.user = config.user
    if (config.password) credentials.password = config.password

    const thick = oracledb.thin === false
    const configDir = config.oracleConfigLocation || undefined
    const poolMax = BksConfig.db.oracle?.maxConnections || 4
    const base: oracledb.PoolAttributes = {
      connectString,
      poolMin: 0,
      poolMax,
      poolIncrement: 1,
    }
    // thick mode reads the configuration directory from initOracleClient()
    if (!thick && configDir) base.configDir = configDir

    if (thick && this.privilege !== undefined) {
      if (this.privilege === oracledb.SYSDBA) {
        // Thick mode homogeneous pools can't carry a privilege, so the
        // credentials are passed on each getConnection() call instead.
        this.pool = await oracledb.createPool({ ...base, homogeneous: false, poolMin: 0 })
        this.heterogeneousCredentials = { ...credentials, privilege: this.privilege }
      } else {
        // Other roles aren't available through a thick mode pool.
        this.standaloneConfig = { ...credentials, connectString, privilege: this.privilege }
      }
      return
    }

    const attributes: oracledb.PoolAttributes = { ...base, ...credentials }
    if (thick && !credentials.user) attributes.externalAuth = true
    if (this.privilege !== undefined) attributes.privilege = this.privilege
    this.pool = await oracledb.createPool(attributes)
  }

  /** A connection from the pool (or a standalone one for some roles). Close it when done. */
  async getPoolConnection(): Promise<oracledb.Connection> {
    if (this.standaloneConfig) {
      return await oracledb.getConnection(this.standaloneConfig)
    }
    if (!this.pool) {
      throw new Error('Not connected to Oracle')
    }
    if (this.heterogeneousCredentials) {
      return await this.pool.getConnection(this.heterogeneousCredentials)
    }
    return await this.pool.getConnection()
  }

  private async releasePoolConnection(connection: oracledb.Connection) {
    try {
      await connection.close()
    } catch (err) {
      log.warn('Failed to release Oracle connection', err)
    }
  }

  /** Runs a query on its own connection and returns the rows as objects. */
  async driverExecuteSimple(sql: string, binds: oracledb.BindParameters = {}): Promise<any[]> {
    const connection = await this.getPoolConnection()
    try {
      const result = await connection.execute(sql, binds, {
        outFormat: oracledb.OUT_FORMAT_OBJECT,
        fetchTypeHandler,
      })
      return result.rows ?? []
    } finally {
      await this.releasePoolConnection(connection)
    }
  }

  private async loadSessionInfo() {
    let rows: any[]
    try {
      rows = await this.driverExecuteSimple(
        `SELECT (SELECT BANNER FROM V$VERSION WHERE ROWNUM = 1) AS BANNER, SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA') AS CURRENT_SCHEMA FROM DUAL`
      )
    } catch (err) {
      // V$VERSION isn't visible to every user
      if (!/ORA-00942|ORA-01031/.test(err?.message ?? '')) throw err
      rows = await this.driverExecuteSimple(
        `SELECT SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA') AS CURRENT_SCHEMA FROM DUAL`
      )
    }
    const row = rows?.[0] ?? {}
    this.banner = row.BANNER || 'Oracle'
    this.currentSchema = row.CURRENT_SCHEMA || this.server.config.user?.toUpperCase() || null
    const match = this.banner.match(/Release\s+(\d+)/i) || this.banner.match(/\b(\d+)(?:ai|c|g|i)\b/i)
    this.majorVersion = match ? Number(match[1]) : null
  }

  protected async checkIsConnected(): Promise<boolean> {
    try {
      await this.driverExecuteSimple('SELECT 1 FROM DUAL')
      return true
    } catch (_e) {
      return false
    }
  }

  // DB Metadata ****************************************************************

  async supportedFeatures(): Promise<SupportedFeatures> {
    return {
      customRoutines: true,
      comments: true,
      properties: true,
      partitions: false,
      editPartitions: false,
      backups: false,
      backDirFormat: false,
      restore: false,
      indexNullsNotDistinct: false,
      transactions: true,
      filterTypes: ['standard'],
    }
  }

  async versionString(): Promise<string> {
    return this.banner
  }

  async defaultSchema(): Promise<string | null> {
    return this.currentSchema
  }

  getBuilder(table: string, schema?: string): OracleChangeBuilder {
    return new OracleChangeBuilder(table, schema)
  }

  wrapIdentifier(value: string): string {
    if (value === '*') return value
    return D.wrapIdentifier(value)
  }

  private get modernSyntax(): boolean {
    // OFFSET/FETCH arrived in 12c
    return this.majorVersion === null || this.majorVersion >= 12
  }

  private qualify(name: string, schema?: string | null): string {
    return schema ? `${this.wrapIdentifier(schema)}.${this.wrapIdentifier(name)}` : this.wrapIdentifier(name)
  }

  private literal(value: any): string {
    if (_.isNil(value)) return 'NULL'
    if (_.isBoolean(value)) return value ? '1' : '0'
    if (_.isNumber(value) || typeof value === 'bigint') return value.toString()
    if (Buffer.isBuffer(value)) return `hextoraw('${value.toString('hex')}')`
    if (_.isTypedArray(value)) return `hextoraw('${Buffer.from(value as Uint8Array).toString('hex')}')`
    if (_.isDate(value)) return `TIMESTAMP '${value.toISOString().replace('T', ' ').replace('Z', '')}'`
    return `'${String(value).replaceAll("'", "''")}'`
  }

  /** Hides schemas owned by Oracle, keeping the session's own schema visible. */
  private userSchemaCondition(column: string): string {
    const own = `${column} = SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA')`
    if (this.majorVersion !== null && this.majorVersion < 12) {
      const list = LEGACY_SYSTEM_SCHEMAS.map((s) => `'${s}'`).join(', ')
      return `(${column} NOT IN (${list}) OR ${own})`
    }
    return `(${column} NOT IN (SELECT username FROM all_users WHERE oracle_maintained = 'Y') OR ${own})`
  }

  private schemaCondition(filter: FilterOptions | SchemaFilterOptions | undefined, column: string): string {
    const identity = (s: string) => s
    if ((filter as FilterOptions)?.schema) {
      return buildSchemaFilter(filter, column, identity)
    }
    const conditions = [this.userSchemaCondition(column)]
    const rest = filter ? buildSchemaFilter(filter, column, identity) : null
    if (rest) conditions.push(rest)
    return conditions.join(' AND ')
  }

  // List schema information ****************************************************

  async listDatabases(_filter?: DatabaseFilterOptions): Promise<string[]> {
    let rows: any[]
    try {
      rows = (await this.driverExecuteSingle(`SELECT SYS_CONTEXT('USERENV', 'CON_NAME') AS NAME FROM DUAL`)).rows
    } catch (_e) {
      // CON_NAME arrived with multitenant (12c)
      rows = (await this.driverExecuteSingle(`SELECT SYS_CONTEXT('USERENV', 'DB_NAME') AS NAME FROM DUAL`)).rows
    }
    const names = rows.map((r) => r.NAME).filter((n) => !!n)
    if (this.db && !names.includes(this.db) && !names.map((n) => n.toUpperCase()).includes(this.db.toUpperCase())) {
      names.push(this.db)
    }
    return _.uniq(names)
  }

  async listSchemas(filter?: SchemaFilterOptions): Promise<string[]> {
    const condition = this.schemaCondition(filter, 'username')
    const sql = `
      SELECT username AS SCHEMA_NAME
      FROM all_users
      WHERE ${condition}
      ORDER BY username
    `
    const { rows } = await this.driverExecuteSingle(sql)
    const schemas = rows.map((r) => r.SCHEMA_NAME)
    if (this.currentSchema && !schemas.includes(this.currentSchema) && !(filter as FilterOptions)?.schema && !filter?.only?.length) {
      schemas.unshift(this.currentSchema)
    }
    return schemas
  }

  async listTables(filter?: FilterOptions): Promise<TableOrView[]> {
    const sql = `
      SELECT t.owner AS SCHEMA_NAME, t.table_name AS TABLE_NAME
      FROM all_tables t
      WHERE ${this.schemaCondition(filter, 't.owner')}
        AND t.nested = 'NO'
        AND t.secondary = 'N'
        AND (t.dropped IS NULL OR t.dropped = 'NO')
        AND t.iot_type IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM all_mviews m WHERE m.owner = t.owner AND m.mview_name = t.table_name
        )
      ORDER BY t.owner, t.table_name
    `
    const { rows } = await this.driverExecuteSingle(sql)
    return rows.map((r) => ({ schema: r.SCHEMA_NAME, name: r.TABLE_NAME, entityType: 'table' }))
  }

  async listViews(filter?: FilterOptions): Promise<TableOrView[]> {
    const sql = `
      SELECT v.owner AS SCHEMA_NAME, v.view_name AS VIEW_NAME
      FROM all_views v
      WHERE ${this.schemaCondition(filter, 'v.owner')}
      ORDER BY v.owner, v.view_name
    `
    const { rows } = await this.driverExecuteSingle(sql)
    return rows.map((r) => ({ schema: r.SCHEMA_NAME, name: r.VIEW_NAME, entityType: 'view' }))
  }

  async listMaterializedViews(filter?: FilterOptions): Promise<TableOrView[]> {
    const sql = `
      SELECT m.owner AS SCHEMA_NAME, m.mview_name AS VIEW_NAME
      FROM all_mviews m
      WHERE ${this.schemaCondition(filter, 'm.owner')}
      ORDER BY m.owner, m.mview_name
    `
    const { rows } = await this.driverExecuteSingle(sql)
    return rows.map((r) => ({ schema: r.SCHEMA_NAME, name: r.VIEW_NAME, entityType: 'materialized-view' }))
  }

  async listMaterializedViewColumns(table: string, schema?: string): Promise<TableColumn[]> {
    const columns = await this.listTableColumns(table, schema)
    return columns.map((c) => ({
      columnName: c.columnName,
      dataType: c.dataType,
      schemaName: c.schemaName,
      tableName: c.tableName,
    }))
  }

  async listRoutines(filter?: FilterOptions): Promise<Routine[]> {
    const objectsSql = `
      SELECT o.object_id AS OBJECT_ID, o.owner AS SCHEMA_NAME, o.object_name AS NAME, o.object_type AS OBJECT_TYPE
      FROM all_objects o
      WHERE o.object_type IN ('PROCEDURE', 'FUNCTION')
        AND ${this.schemaCondition(filter, 'o.owner')}
      ORDER BY o.owner, o.object_name
    `
    const argsSql = `
      SELECT a.object_id AS OBJECT_ID, a.argument_name AS ARGUMENT_NAME, a.position AS POSITION,
        a.data_type AS DATA_TYPE, a.data_length AS DATA_LENGTH, a.in_out AS IN_OUT
      FROM all_arguments a
      WHERE a.package_name IS NULL
        AND a.data_level = 0
        AND ${this.schemaCondition(filter, 'a.owner')}
      ORDER BY a.object_id, a.position
    `
    const { rows } = await this.driverExecuteSingle(objectsSql)
    if (rows.length === 0) return []
    const args = (await this.driverExecuteSingle(argsSql)).rows
    const grouped = _.groupBy(args, (a) => String(a.OBJECT_ID))

    return rows.map((r) => {
      const id = String(r.OBJECT_ID)
      const routineArgs = grouped[id] || []
      const returnArg = routineArgs.find((a) => Number(a.POSITION) === 0 && !a.ARGUMENT_NAME)
      const params = routineArgs.filter((a) => a !== returnArg && a.ARGUMENT_NAME)
      return {
        id,
        schema: r.SCHEMA_NAME,
        name: r.NAME,
        type: r.OBJECT_TYPE === 'FUNCTION' ? 'function' : 'procedure',
        returnType: returnArg?.DATA_TYPE ?? null,
        entityType: 'routine',
        routineParams: params.map((p) => ({
          name: p.ARGUMENT_NAME,
          type: [p.IN_OUT, p.DATA_TYPE].filter((v) => !!v && v !== 'IN').join(' ') || p.DATA_TYPE,
          length: p.DATA_LENGTH || undefined,
        })),
      } as Routine
    })
  }

  private formatDataType(row: any): string {
    const type: string = row.DATA_TYPE
    if (!type) return type
    if (CHAR_LENGTH_TYPES.includes(type) && row.CHAR_LENGTH) {
      return `${type}(${row.CHAR_LENGTH})`
    }
    if (BYTE_LENGTH_TYPES.includes(type) && row.DATA_LENGTH) {
      return `${type}(${row.DATA_LENGTH})`
    }
    if (type === 'NUMBER') {
      if (_.isNil(row.DATA_PRECISION)) {
        return row.DATA_SCALE === 0 ? 'INTEGER' : 'NUMBER'
      }
      return row.DATA_SCALE ? `NUMBER(${row.DATA_PRECISION},${row.DATA_SCALE})` : `NUMBER(${row.DATA_PRECISION})`
    }
    if (type === 'FLOAT' && !_.isNil(row.DATA_PRECISION)) {
      return `FLOAT(${row.DATA_PRECISION})`
    }
    return type
  }

  async listTableColumns(table?: string, schema: string = this.currentSchema): Promise<ExtendedTableColumn[]> {
    const binds: Record<string, any> = {}
    const clauses = [`c.hidden_column = 'NO'`]
    if (schema) {
      clauses.push('c.owner = :schemaName')
      binds.schemaName = schema
    }
    if (table) {
      clauses.push('c.table_name = :tableName')
      binds.tableName = table
    }
    const sql = `
      SELECT c.owner AS SCHEMA_NAME, c.table_name AS TABLE_NAME, c.column_name AS COLUMN_NAME,
        c.column_id AS COLUMN_ID, c.data_type AS DATA_TYPE, c.data_length AS DATA_LENGTH,
        c.char_length AS CHAR_LENGTH, c.data_precision AS DATA_PRECISION, c.data_scale AS DATA_SCALE,
        c.nullable AS NULLABLE, c.data_default AS DATA_DEFAULT, c.virtual_column AS VIRTUAL_COLUMN,
        cc.comments AS COMMENTS
      FROM all_tab_cols c
      LEFT JOIN all_col_comments cc
        ON cc.owner = c.owner AND cc.table_name = c.table_name AND cc.column_name = c.column_name
      WHERE ${clauses.join(' AND ')}
      ORDER BY c.table_name, c.column_id
    `
    const { rows } = await this.driverExecuteSingle(sql, { binds })
    return rows.map((row) => {
      const rawDefault = _.isNil(row.DATA_DEFAULT) ? null : String(row.DATA_DEFAULT).trim()
      const generated = row.VIRTUAL_COLUMN === 'YES'
      const defaultValue = generated || !rawDefault || rawDefault.toUpperCase() === 'NULL' ? null : rawDefault
      return {
        schemaName: row.SCHEMA_NAME,
        tableName: row.TABLE_NAME,
        columnName: row.COLUMN_NAME,
        dataType: this.formatDataType(row),
        ordinalPosition: Number(row.COLUMN_ID),
        nullable: row.NULLABLE === 'Y',
        defaultValue,
        hasDefault: !_.isNil(defaultValue),
        generated,
        generationExpression: generated ? rawDefault : undefined,
        comment: row.COMMENTS ?? null,
        bksField: this.parseTableColumn(row),
      }
    })
  }

  async listTableTriggers(table: string, schema: string = this.currentSchema): Promise<TableTrigger[]> {
    const sql = `
      SELECT trigger_name AS TRIGGER_NAME, trigger_type AS TRIGGER_TYPE,
        triggering_event AS TRIGGERING_EVENT, when_clause AS WHEN_CLAUSE,
        trigger_body AS TRIGGER_BODY
      FROM all_triggers
      WHERE table_owner = :schemaName AND table_name = :tableName
      ORDER BY trigger_name
    `
    const { rows } = await this.driverExecuteSingle(sql, { binds: { schemaName: schema, tableName: table } })
    return rows.map((row) => {
      const type: string = row.TRIGGER_TYPE || ''
      const timing = type.startsWith('BEFORE') ? 'BEFORE' : type.startsWith('AFTER') ? 'AFTER' : type.startsWith('INSTEAD OF') ? 'INSTEAD OF' : type
      return {
        name: row.TRIGGER_NAME,
        timing,
        manipulation: row.TRIGGERING_EVENT,
        action: row.TRIGGER_BODY ? String(row.TRIGGER_BODY).trim() : null,
        condition: row.WHEN_CLAUSE || null,
        table,
        schema,
      }
    })
  }

  async listTableIndexes(table: string, schema: string = this.currentSchema): Promise<TableIndex[]> {
    const sql = `
      SELECT i.index_name AS INDEX_NAME, i.uniqueness AS UNIQUENESS,
        ic.column_name AS COLUMN_NAME, ic.column_position AS COLUMN_POSITION, ic.descend AS DESCEND,
        ie.column_expression AS COLUMN_EXPRESSION,
        (SELECT COUNT(*) FROM all_constraints c
          WHERE c.owner = i.table_owner AND c.table_name = i.table_name
            AND c.constraint_type = 'P' AND c.index_name = i.index_name) AS IS_PRIMARY
      FROM all_indexes i
      JOIN all_ind_columns ic ON ic.index_owner = i.owner AND ic.index_name = i.index_name
      LEFT JOIN all_ind_expressions ie
        ON ie.index_owner = ic.index_owner AND ie.index_name = ic.index_name AND ie.column_position = ic.column_position
      WHERE i.table_owner = :schemaName AND i.table_name = :tableName
      ORDER BY i.index_name, ic.column_position
    `
    const { rows } = await this.driverExecuteSingle(sql, { binds: { schemaName: schema, tableName: table } })
    const grouped = _.groupBy(rows, 'INDEX_NAME')
    return Object.keys(grouped).map((name) => {
      const parts = _.sortBy(grouped[name], (r) => Number(r.COLUMN_POSITION))
      return {
        id: name,
        table,
        schema,
        name,
        unique: parts[0].UNIQUENESS === 'UNIQUE',
        primary: Number(parts[0].IS_PRIMARY) > 0,
        columns: parts.map((p) => {
          let columnName = p.COLUMN_NAME
          // descending index columns are stored as expressions, eg "NAME"
          if (p.DESCEND === 'DESC' && p.COLUMN_EXPRESSION) {
            columnName = D.unwrapIdentifier(String(p.COLUMN_EXPRESSION).trim())
          }
          return { name: columnName, order: p.DESCEND === 'DESC' ? 'DESC' : 'ASC' }
        }),
      } as TableIndex
    })
  }

  async getPrimaryKeys(table: string, schema: string = this.currentSchema): Promise<PrimaryKeyColumn[]> {
    const sql = `
      SELECT cols.column_name AS COLUMN_NAME, cols.position AS POSITION
      FROM all_constraints cons
      JOIN all_cons_columns cols ON cols.owner = cons.owner AND cols.constraint_name = cons.constraint_name
      WHERE cons.constraint_type = 'P' AND cons.owner = :schemaName AND cons.table_name = :tableName
      ORDER BY cols.position
    `
    const { rows } = await this.driverExecuteSingle(sql, { binds: { schemaName: schema, tableName: table } })
    return rows.map((r) => ({ columnName: r.COLUMN_NAME, position: Number(r.POSITION) }))
  }

  async getPrimaryKey(table: string, schema: string = this.currentSchema): Promise<string | null> {
    const keys = await this.getPrimaryKeys(table, schema)
    return keys.length === 1 ? keys[0].columnName : null
  }

  private foreignKeySql(where: string) {
    return `
      SELECT c.constraint_name AS CONSTRAINT_NAME,
        c.owner AS FROM_SCHEMA, c.table_name AS FROM_TABLE, fc.column_name AS FROM_COLUMN,
        r.owner AS TO_SCHEMA, r.table_name AS TO_TABLE, rc.column_name AS TO_COLUMN,
        fc.position AS ORDINAL_POSITION, c.delete_rule AS ON_DELETE
      FROM all_constraints c
      JOIN all_cons_columns fc ON fc.owner = c.owner AND fc.constraint_name = c.constraint_name
      JOIN all_constraints r ON r.owner = c.r_owner AND r.constraint_name = c.r_constraint_name
      JOIN all_cons_columns rc ON rc.owner = r.owner AND rc.constraint_name = r.constraint_name AND rc.position = fc.position
      WHERE c.constraint_type = 'R' AND ${where}
      ORDER BY c.constraint_name, fc.position
    `
  }

  async getOutgoingKeys(table: string, schema: string = this.currentSchema): Promise<TableKey[]> {
    const sql = this.foreignKeySql('c.owner = :schemaName AND c.table_name = :tableName')
    const { rows } = await this.driverExecuteSingle(sql, { binds: { schemaName: schema, tableName: table } })
    return this.parseForeignKeys(rows)
  }

  async getIncomingKeys(table: string, schema: string = this.currentSchema): Promise<TableKey[]> {
    const sql = this.foreignKeySql('r.owner = :schemaName AND r.table_name = :tableName')
    const { rows } = await this.driverExecuteSingle(sql, { binds: { schemaName: schema, tableName: table } })
    return this.parseForeignKeys(rows)
  }

  /** Oracle folds unquoted aliases to upper case. */
  protected parseForeignKeyRow(row: any): ForeignKeyRow {
    const get = (key: string) => row[key.toUpperCase()] ?? row[key]
    const constraintName = get('constraint_name')
    const position = get('ordinal_position')
    return {
      constraintName: constraintName == null ? undefined : String(constraintName),
      fromSchema: get('from_schema') ?? '',
      fromTable: get('from_table'),
      fromColumn: get('from_column'),
      toSchema: get('to_schema') ?? '',
      toTable: get('to_table'),
      toColumn: get('to_column'),
      ordinalPosition: position == null ? undefined : Number(position),
      onUpdate: get('on_update') ?? undefined,
      onDelete: get('on_delete') ?? undefined,
    }
  }

  async getTableReferences(table: string, schema: string = this.currentSchema): Promise<string[]> {
    const sql = `
      SELECT DISTINCT r.table_name AS TABLE_NAME
      FROM all_constraints c
      JOIN all_constraints r ON r.owner = c.r_owner AND r.constraint_name = c.r_constraint_name
      WHERE c.constraint_type = 'R' AND c.owner = :schemaName AND c.table_name = :tableName
    `
    const { rows } = await this.driverExecuteSingle(sql, { binds: { schemaName: schema, tableName: table } })
    return rows.map((r) => r.TABLE_NAME)
  }

  private async segmentBytes(name: string, schema: string, types: string[]): Promise<number | undefined> {
    const typeList = types.map((t) => `'${t}'`).join(', ')
    const queries = [
      {
        sql: `SELECT SUM(bytes) AS BYTES FROM dba_segments WHERE owner = :schemaName AND segment_name = :name AND segment_type IN (${typeList})`,
        binds: { schemaName: schema, name },
      },
    ]
    if (schema === this.currentSchema) {
      queries.push({
        sql: `SELECT SUM(bytes) AS BYTES FROM user_segments WHERE segment_name = :name AND segment_type IN (${typeList})`,
        binds: { name } as any,
      })
    }
    for (const q of queries) {
      try {
        const rows = await this.driverExecuteSimple(q.sql, q.binds)
        const bytes = rows?.[0]?.BYTES
        return _.isNil(bytes) ? 0 : Number(bytes)
      } catch (_e) {
        // try the next view, dba_segments needs extra privileges
      }
    }
    return undefined
  }

  private async indexSegmentBytes(table: string, schema: string): Promise<number | undefined> {
    const sql = `
      SELECT SUM(s.bytes) AS BYTES
      FROM dba_segments s
      JOIN all_indexes i ON i.owner = s.owner AND i.index_name = s.segment_name
      WHERE i.table_owner = :schemaName AND i.table_name = :tableName
    `
    try {
      const rows = await this.driverExecuteSimple(sql, { schemaName: schema, tableName: table })
      return Number(rows?.[0]?.BYTES ?? 0)
    } catch (_e) {
      if (schema !== this.currentSchema) return undefined
      try {
        const rows = await this.driverExecuteSimple(`
          SELECT SUM(s.bytes) AS BYTES
          FROM user_segments s
          JOIN user_indexes i ON i.index_name = s.segment_name
          WHERE i.table_name = :tableName
        `, { tableName: table })
        return Number(rows?.[0]?.BYTES ?? 0)
      } catch (_e2) {
        return undefined
      }
    }
  }

  async getTableProperties(table: string, schema: string = this.currentSchema): Promise<TableProperties | null> {
    const [description, created, indexes, relations, triggers, size, indexSize] = await Promise.all([
      this.getTableDescription(table, schema),
      this.driverExecuteSingle(
        `SELECT created AS CREATED FROM all_objects WHERE owner = :schemaName AND object_name = :tableName AND object_type = 'TABLE'`,
        { binds: { schemaName: schema, tableName: table } }
      ).then((r) => r.rows[0]?.CREATED).catch(() => undefined),
      this.listTableIndexes(table, schema),
      this.getTableKeys(table, schema),
      this.listTableTriggers(table, schema),
      this.segmentBytes(table, schema, ['TABLE', 'TABLE PARTITION', 'TABLE SUBPARTITION', 'LOBSEGMENT']),
      this.indexSegmentBytes(table, schema),
    ])

    return {
      description,
      size,
      indexSize,
      indexes,
      relations,
      triggers,
      owner: schema,
      createdAt: created ? new Date(created).toISOString() : undefined,
    }
  }

  private async getTableDescription(table: string, schema: string): Promise<string | null> {
    const { rows } = await this.driverExecuteSingle(
      `SELECT comments AS COMMENTS FROM all_tab_comments WHERE owner = :schemaName AND table_name = :tableName`,
      { binds: { schemaName: schema, tableName: table } }
    )
    return rows[0]?.COMMENTS ?? null
  }

  async getTableLength(table: string, schema: string = this.currentSchema): Promise<number> {
    const { rows } = await this.driverExecuteSingle(`SELECT COUNT(*) AS TOTAL FROM ${this.qualify(table, schema)}`)
    return Number(rows[0]?.TOTAL ?? 0)
  }

  async getQuerySelectTop(table: string, limit: number, schema: string = this.currentSchema): Promise<string> {
    const from = this.qualify(table, schema)
    if (!this.modernSyntax) {
      return `SELECT * FROM ${from} WHERE ROWNUM <= ${limit}`
    }
    return `SELECT * FROM ${from} FETCH FIRST ${limit} ROWS ONLY`
  }

  // Queries ********************************************************************

  private toNgResult(result: OracleResult, command: IdentifyResult | null): NgQueryResult {
    const fields = result.columns.map((c, idx) => ({
      id: `c${idx}`,
      name: c.name,
      dataType: c.dbTypeName,
    }))
    const ids = fields.map((f) => f.id)
    const rows = result.arrayMode
      ? result.rows.map((r) => _.zipObject(ids, r))
      : result.rows.map((r) => _.zipObject(ids, result.columns.map((c) => r[c.name])))
    return {
      command: command?.type || (fields.length ? 'SELECT' : undefined),
      rows,
      fields,
      rowCount: rows.length,
      affectedRows: result.rowsAffected,
      text: command?.text,
    }
  }

  async executeQuery(queryText: string, options: OracleExecuteOptions = {}): Promise<NgQueryResult[]> {
    const { onConnection, isCanceled, tabId, ...rest } = options
    const commands = this.identifyCommands(queryText)
    const reserved = !_.isNil(tabId) && this.reservedConnections.has(tabId)

    let connection = rest.connection ?? (reserved ? this.peekConnection(tabId) : null)
    const ownsConnection = !connection
    if (!connection) connection = await this.getPoolConnection()
    onConnection?.(connection)

    // explicit connections (apply changes, import) and tab transactions commit on their own
    const autoCommit = rest.autoCommit ?? (!rest.connection && !reserved)
    const results: NgQueryResult[] = []

    try {
      for (const command of commands) {
        if (isCanceled?.()) {
          throw new Error('Query canceled by user')
        }

        if (command.executionType === 'TRANSACTION' && reserved) {
          if (command.type === 'COMMIT') {
            await this.commitTransaction(tabId)
            continue
          }
          if (command.type === 'ROLLBACK') {
            await this.rollbackTransaction(tabId)
            continue
          }
          if (command.type === 'BEGIN_TRANSACTION') {
            await this.startTransaction(tabId)
            continue
          }
        }

        const sql = prepareOracleStatement(command.text)
        if (!sql) continue

        const result = await this.driverExecuteSingle(sql, {
          ...rest,
          connection,
          autoCommit,
          arrayMode: true,
        })
        results.push(this.toNgResult(result, command))
      }
    } finally {
      if (ownsConnection) await this.releasePoolConnection(connection)
    }

    return results
  }

  async query(queryText: string, tabId?: number, options: any = {}): Promise<CancelableQuery> {
    let connection: oracledb.Connection | null = null
    let canceled = false

    return {
      execute: async (): Promise<NgQueryResult[]> => {
        try {
          return await this.executeQuery(queryText, {
            ...options,
            tabId,
            onConnection: (c) => { connection = c },
            isCanceled: () => canceled,
          })
        } catch (err) {
          // ORA-01013: user requested cancel of current operation
          if (canceled || /ORA-01013|NJS-?0*18\b/.test(err?.message ?? '')) {
            err.sqlectronError = 'CANCELED_BY_USER'
          }
          throw err
        } finally {
          connection = null
        }
      },
      cancel: async (): Promise<void> => {
        canceled = true
        if (connection) {
          await connection.break()
        }
      },
    }
  }

  protected async rawExecuteQuery(q: string, options: OracleExecuteOptions): Promise<OracleResult | OracleResult[]> {
    if (options.multiple) {
      const statements: IdentifyResult[] = options.statements ?? this.identifyCommands(q)
      const results: OracleResult[] = []
      for (const statement of statements) {
        const sql = prepareOracleStatement(statement.text)
        if (!sql) continue
        results.push(await this.runOne(sql, options))
      }
      return results
    }
    return await this.runOne(q, options)
  }

  private async runOne(sql: string, options: OracleExecuteOptions): Promise<OracleResult> {
    const connection = options.connection ?? await this.getPoolConnection()
    try {
      log.debug('Running query', sql)
      const result = await connection.execute(sql, options.binds ?? {}, {
        outFormat: options.arrayMode ? oracledb.OUT_FORMAT_ARRAY : oracledb.OUT_FORMAT_OBJECT,
        autoCommit: options.autoCommit ?? !options.connection,
        fetchTypeHandler,
      })
      return {
        rows: result.rows ?? [],
        columns: result.metaData ?? [],
        arrayMode: !!options.arrayMode,
        rowsAffected: result.rowsAffected ?? 0,
      }
    } finally {
      if (!options.connection) await this.releasePoolConnection(connection)
    }
  }

  parseQueryResultColumns(qr: OracleResult): BksField[] {
    return qr.columns.map((c) => ({
      name: c.name,
      bksType: BINARY_TYPE_NAMES.includes(c.dbTypeName) ? 'BINARY' : 'UNKNOWN',
    }))
  }

  protected parseTableColumn(column: { COLUMN_NAME: string, DATA_TYPE: string }): BksField {
    return {
      name: column.COLUMN_NAME,
      bksType: BINARY_TYPE_NAMES.includes(column.DATA_TYPE) ? 'BINARY' : 'UNKNOWN',
    }
  }

  // Table data *****************************************************************

  private buildFilterString(filters: string | TableFilter[]): string {
    if (_.isString(filters)) {
      return filters.trim() ? `WHERE ${filters}` : ''
    }
    if (!filters || filters.length === 0) return ''
    const conditions = filters.map((item) => {
      const field = this.wrapIdentifier(item.field)
      const type = item.type.toUpperCase()
      if (type === 'IS' || type === 'IS NOT') {
        return `${field} ${type} NULL`
      }
      if (_.isArray(item.value)) {
        return `${field} ${type} (${item.value.map((v) => this.literal(v)).join(',')})`
      }
      return `${field} ${type} ${this.literal(item.value)}`
    })
    return `WHERE ${joinFilters(conditions, filters)}`
  }

  private buildOrderBy(orderBy: OrderBy[]): string {
    if (!orderBy || orderBy.length === 0) return ''
    const parts = orderBy.map((item: any) => {
      if (_.isObject(item)) {
        const o = item as OrderBy
        return `${this.wrapIdentifier(o.field)} ${(o.dir || 'ASC').toUpperCase()}`
      }
      return this.wrapIdentifier(item)
    })
    return `ORDER BY ${parts.join(', ')}`
  }

  private buildSelect(
    table: string,
    offset: number | null,
    limit: number | null,
    orderBy: OrderBy[],
    filters: string | TableFilter[],
    schema?: string,
    selects: string[] = ['*']
  ): string {
    const columns = (selects?.length ? selects : ['*']).map((s) => this.wrapIdentifier(s)).join(', ')
    const base = `SELECT ${columns} FROM ${this.qualify(table, schema)} ${this.buildFilterString(filters)} ${this.buildOrderBy(orderBy)}`.trim()
    const paged = _.isNumber(offset) && _.isNumber(limit)
    if (!paged) return base

    if (this.modernSyntax) {
      return `${base} OFFSET ${offset} ROWS FETCH NEXT ${limit} ROWS ONLY`
    }
    return `SELECT * FROM (SELECT bks_inner.*, ROWNUM AS BKS_ROWNUM FROM (${base}) bks_inner WHERE ROWNUM <= ${offset + limit}) WHERE BKS_ROWNUM > ${offset}`
  }

  async selectTopSql(
    table: string,
    offset: number,
    limit: number,
    orderBy: OrderBy[],
    filters: string | TableFilter[],
    schema: string = this.currentSchema,
    selects: string[] = ['*']
  ): Promise<string> {
    return this.buildSelect(table, offset, limit, orderBy, filters, schema, selects)
  }

  async selectTop(
    table: string,
    offset: number,
    limit: number,
    orderBy: OrderBy[],
    filters: string | TableFilter[],
    schema: string = this.currentSchema,
    selects: string[] = ['*']
  ): Promise<TableResult> {
    const sql = await this.selectTopSql(table, offset, limit, orderBy, filters, schema, selects)
    const result = await this.driverExecuteSingle(sql)
    if (!this.modernSyntax) {
      result.columns = result.columns.filter((c) => c.name !== 'BKS_ROWNUM')
      result.rows.forEach((r) => delete r.BKS_ROWNUM)
    }
    const fields = this.parseQueryResultColumns(result)
    const rows = await this.serializeQueryResult(result, fields)
    return { result: rows, fields }
  }

  private cursorFor(query: string, chunkSize: number): OracleCursor {
    return new OracleCursor(prepareOracleStatement(query), chunkSize, {
      acquire: () => this.getPoolConnection(),
      release: (connection) => this.releasePoolConnection(connection),
      executeOptions: { fetchTypeHandler },
    })
  }

  async selectTopStream(
    table: string,
    orderBy: OrderBy[],
    filters: string | TableFilter[],
    chunkSize: number,
    schema: string = this.currentSchema
  ): Promise<StreamResults> {
    const query = this.buildSelect(table, null, null, orderBy, filters, schema)
    const columns = await this.listTableColumns(table, schema)
    const totalRows = await this.getTableLength(table, schema)
    return {
      totalRows,
      columns,
      cursor: this.cursorFor(query, chunkSize),
    }
  }

  async queryStream(query: string, chunkSize: number): Promise<StreamResults> {
    // The statement only runs when the cursor starts, so it is never run twice.
    return { cursor: this.cursorFor(query, chunkSize) }
  }

  // Changes ********************************************************************

  createUpsertSQL({ schema, name }: DatabaseEntity, data: { [key: string]: any }[], primaryKeys: string[]): string {
    const columns = _.uniq([...primaryKeys, ...Object.keys(data[0])])
    const others = columns.filter((c) => !primaryKeys.includes(c))
    const w = (s: string) => this.wrapIdentifier(s)

    const selects = data.map((row, idx) => {
      const values = columns.map((c) => idx === 0 ? `${this.literal(row[c])} AS ${w(c)}` : this.literal(row[c]))
      return `SELECT ${values.join(', ')} FROM dual`
    }).join('\n        UNION ALL\n        ')

    const on = primaryKeys.map((pk) => `target.${w(pk)} = source.${w(pk)}`).join(' AND ')
    const updates = others.map((c) => `target.${w(c)} = source.${w(c)}`).join(', ')
    const matched = others.length ? `
      WHEN MATCHED THEN
        UPDATE SET
          ${updates}` : ''

    return `
      MERGE INTO ${this.qualify(name, schema)} target
      USING (
        ${selects}
      ) source ON (${on})${matched}
      WHEN NOT MATCHED THEN
        INSERT (${columns.map(w).join(', ')})
        VALUES (${columns.map((c) => `source.${w(c)}`).join(', ')});`
  }

  async executeApplyChanges(changes: TableChanges, tabId?: number): Promise<TableUpdateResult[]> {
    const reserved = !_.isNil(tabId) && this.reservedConnections.has(tabId)
    const connection = reserved ? this.peekConnection(tabId) : await this.getPoolConnection()
    const run = (sql: string) => this.driverExecuteSingle(prepareOracleStatement(sql), { connection, autoCommit: false })

    try {
      const statements: string[] = []
      for (const insert of changes.inserts || []) {
        const columns = await this.listTableColumns(insert.table, insert.schema)
        statements.push(buildInsertQuery(this.knex, insert, { columns }))
      }
      statements.push(...buildUpdateQueries(this.knex, changes.updates || []))
      statements.push(...buildDeleteQueries(this.knex, changes.deletes || []))

      for (const sql of statements) {
        await run(sql)
      }

      const results: TableUpdateResult[] = []
      for (const sql of buildSelectQueriesFromUpdates(this.knex, changes.updates || [])) {
        const result = await run(sql)
        if (result.rows[0]) results.push(result.rows[0])
      }

      if (!reserved) await connection.commit()
      return results
    } catch (err) {
      if (!reserved) {
        try {
          await connection.rollback()
        } catch (rollbackError) {
          log.warn('Rollback failed', rollbackError)
        }
      }
      throw err
    } finally {
      if (!reserved) await this.releasePoolConnection(connection)
    }
  }

  async setTableDescription(table: string, description: string, schema: string = this.currentSchema): Promise<string> {
    const sql = `COMMENT ON TABLE ${this.qualify(table, schema)} IS ${this.literal(description ?? '')}`
    await this.driverExecuteSingle(sql)
    return description
  }

  async setElementNameSql(elementName: string, newElementName: string, typeOfElement: DatabaseElement, schema: string = this.currentSchema): Promise<string> {
    switch (typeOfElement) {
      case DatabaseElement.TABLE:
        return `ALTER TABLE ${this.qualify(elementName, schema)} RENAME TO ${this.wrapIdentifier(newElementName)}`
      case DatabaseElement.VIEW:
        // RENAME only works on objects in the session's own schema
        if (schema && this.currentSchema && schema !== this.currentSchema) return ''
        return `RENAME ${this.wrapIdentifier(elementName)} TO ${this.wrapIdentifier(newElementName)}`
      default:
        return ''
    }
  }

  async dropElement(elementName: string, typeOfElement: DatabaseElement, schema: string = this.currentSchema): Promise<void> {
    let sql: string
    switch (typeOfElement) {
      case DatabaseElement.TABLE:
        sql = `DROP TABLE ${this.qualify(elementName, schema)}`
        break
      case DatabaseElement.VIEW:
        sql = `DROP VIEW ${this.qualify(elementName, schema)}`
        break
      case DatabaseElement["MATERIALIZED-VIEW"]:
        sql = `DROP MATERIALIZED VIEW ${this.qualify(elementName, schema)}`
        break
      case DatabaseElement.SCHEMA:
        sql = `DROP USER ${this.wrapIdentifier(elementName)} CASCADE`
        break
      default:
        throw new Error(`Cannot drop ${elementName}: dropping a ${typeOfElement} is not supported for Oracle`)
    }
    await this.driverExecuteSingle(sql)
  }

  async truncateElementSql(elementName: string, typeOfElement: DatabaseElement, schema: string = this.currentSchema): Promise<string> {
    if (typeOfElement !== DatabaseElement.TABLE) return ''
    return `TRUNCATE TABLE ${this.qualify(elementName, schema)}`
  }

  async truncateAllTables(schema: string = this.currentSchema): Promise<void> {
    const tables = await this.listTables({ schema })
    let pending = tables.map((t) => this.qualify(t.name, t.schema))
    // Tables referenced by foreign keys can only be emptied after their
    // children, so keep going round until nothing else can be deleted.
    while (pending.length > 0) {
      const failed: string[] = []
      let lastError: Error | null = null
      for (const table of pending) {
        try {
          await this.driverExecuteSingle(`DELETE FROM ${table}`)
        } catch (err) {
          failed.push(table)
          lastError = err
        }
      }
      if (failed.length === pending.length) throw lastError
      pending = failed
    }
  }

  async duplicateTableSql(tableName: string, duplicateTableName: string, schema: string = this.currentSchema): Promise<string> {
    return `CREATE TABLE ${this.qualify(duplicateTableName, schema)} AS SELECT * FROM ${this.qualify(tableName, schema)}`
  }

  async duplicateTable(tableName: string, duplicateTableName: string, schema: string = this.currentSchema): Promise<void> {
    if (this.readOnlyMode) {
      throw new Error(errorMessages.readOnly)
    }
    const sql = await this.duplicateTableSql(tableName, duplicateTableName, schema)
    await this.driverExecuteSingle(sql)
  }

  // Create structure ***********************************************************

  async listCharsets(): Promise<string[]> {
    return []
  }

  async getDefaultCharset(): Promise<string> {
    return null
  }

  async listCollations(_charset: string): Promise<string[]> {
    return []
  }

  async createDatabase(_databaseName: string, _charset: string, _collation: string): Promise<string> {
    throw new Error('Creating databases is not supported for Oracle. Create a user (schema) or a pluggable database instead.')
  }

  async createDatabaseSQL(): Promise<string> {
    throw new Error('Creating databases is not supported for Oracle.')
  }

  private async getDDL(objectType: string, name: string, schema: string): Promise<string | null> {
    const { rows } = await this.driverExecuteSingle(
      `SELECT DBMS_METADATA.GET_DDL(:objectType, :name, :schemaName) AS DDL FROM DUAL`,
      { binds: { objectType, name, schemaName: schema } }
    )
    const ddl = rows[0]?.DDL
    return ddl ? String(ddl).trim() : null
  }

  async getTableCreateScript(table: string, schema: string = this.currentSchema): Promise<string> {
    return await this.getDDL('TABLE', table, schema)
  }

  async getViewCreateScript(view: string, schema: string = this.currentSchema): Promise<string[]> {
    try {
      const ddl = await this.getDDL('VIEW', view, schema)
      if (ddl) return [ddl]
    } catch (err) {
      log.debug('GET_DDL failed for view, falling back to ALL_VIEWS', err)
    }
    const { rows } = await this.driverExecuteSingle(
      `SELECT text AS TEXT FROM all_views WHERE owner = :schemaName AND view_name = :viewName`,
      { binds: { schemaName: schema, viewName: view } }
    )
    if (!rows[0]) return []
    return [`CREATE OR REPLACE VIEW ${this.qualify(view, schema)} AS\n${String(rows[0].TEXT).trim()}`]
  }

  async getMaterializedViewCreateScript(view: string, schema: string = this.currentSchema): Promise<string[]> {
    try {
      const ddl = await this.getDDL('MATERIALIZED_VIEW', view, schema)
      if (ddl) return [ddl]
    } catch (err) {
      log.debug('GET_DDL failed for materialized view, falling back to ALL_MVIEWS', err)
    }
    const { rows } = await this.driverExecuteSingle(
      `SELECT query AS QUERY FROM all_mviews WHERE owner = :schemaName AND mview_name = :viewName`,
      { binds: { schemaName: schema, viewName: view } }
    )
    if (!rows[0]) return []
    return [`CREATE MATERIALIZED VIEW ${this.qualify(view, schema)} AS\n${String(rows[0].QUERY).trim()}`]
  }

  async getRoutineCreateScript(routine: string, type: string, schema: string = this.currentSchema): Promise<string[]> {
    const objectType = (type || 'procedure').toUpperCase() === 'FUNCTION' ? 'FUNCTION' : 'PROCEDURE'
    try {
      const ddl = await this.getDDL(objectType, routine, schema)
      if (ddl) return [ddl]
    } catch (err) {
      log.debug('GET_DDL failed for routine, falling back to ALL_SOURCE', err)
    }
    const { rows } = await this.driverExecuteSingle(
      `SELECT text AS TEXT FROM all_source WHERE owner = :schemaName AND name = :name AND type = :objectType ORDER BY line`,
      { binds: { schemaName: schema, name: routine, objectType } }
    )
    if (!rows.length) return []
    return [`CREATE OR REPLACE ${rows.map((r) => r.TEXT).join('')}`.trim()]
  }

  // Transactions ***************************************************************

  async reserveConnection(tabId: number): Promise<void> {
    this.throwIfHasConnection(tabId)
    const max = BksConfig.db.oracle?.maxReservedConnections
    if (max && this.reservedConnections.size >= max) {
      throw new Error(errorMessages.maxReservedConnections)
    }
    const connection = await this.getPoolConnection()
    this.pushConnection(tabId, connection)
  }

  async releaseConnection(tabId: number): Promise<void> {
    const connection = this.popConnection(tabId)
    if (!connection) return
    try {
      await connection.rollback()
    } catch (_e) {
      // nothing to roll back, or the connection is already gone
    }
    await this.releasePoolConnection(connection)
  }

  async startTransaction(_tabId: number): Promise<void> {
    // Oracle starts a transaction implicitly with the first change. Reserved
    // connections never auto commit, so there is nothing to do here.
  }

  async commitTransaction(tabId: number): Promise<void> {
    await this.peekConnection(tabId).commit()
  }

  async rollbackTransaction(tabId: number): Promise<void> {
    await this.peekConnection(tabId).rollback()
  }

  // Import *********************************************************************

  protected async runWithConnection<T>(child: (c: oracledb.Connection) => Promise<T>): Promise<T> {
    const connection = await this.getPoolConnection()
    try {
      return await child(connection)
    } finally {
      await this.releasePoolConnection(connection)
    }
  }

  async importStepZero(_table: TableOrView, options?: { connection: any }): Promise<any> {
    return { connection: options?.connection }
  }

  async importTruncateCommand(table: TableOrView, { executeOptions }: ImportFuncOptions): Promise<any> {
    const sql = `TRUNCATE TABLE ${this.qualify(table.name, table.schema)}`
    return await this.driverExecuteSingle(sql, { connection: executeOptions.connection, autoCommit: false })
  }

  async importLineReadCommand(_table: TableOrView, sqlString: string | string[], { executeOptions }: ImportFuncOptions): Promise<any> {
    const sql = _.isArray(sqlString) ? sqlString.join(';') : sqlString
    return await this.executeQuery(sql, { connection: executeOptions.connection, autoCommit: false })
  }

  async importCommitCommand(_table: TableOrView, { executeOptions }: ImportFuncOptions): Promise<any> {
    await (executeOptions.connection as oracledb.Connection).commit()
  }

  async importRollbackCommand(_table: TableOrView, { executeOptions }: ImportFuncOptions): Promise<any> {
    await (executeOptions.connection as oracledb.Connection).rollback()
  }
}

export default async function (server: IDbConnectionServer, database: IDbConnectionDatabase) {
  const client = new OracleClient(server, database)
  await client.connect()
  return client
}
