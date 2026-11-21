import path from 'path'
import _ from 'lodash'
import knexlib from 'knex'
import Client from 'knex/lib/client.js'
import rawLog from '@bksLogger'
import BksConfig from '@/common/bksConfig'
import { joinFilters } from '@/common/utils'
import { errors } from '@/lib/errors'
import Client_Firebird from '@shared/lib/knex-firebird'
import { FirebirdData } from '@shared/lib/dialects/firebird'
import { FirebirdChangeBuilder } from '@shared/lib/sql/change_builder/FirebirdChangeBuilder'
import { ForeignKeyRow, TableKey } from '@shared/lib/dialects/models'
import { IdentifyResult } from 'sql-query-identifier/lib/defines'
import { BasicDatabaseClient, ExecutionContext, QueryLogOptions } from './BasicDatabaseClient'
import {
  BeeCursor,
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
  RoutineType,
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
import { DatabaseElement, IDbConnectionDatabase } from '../types'
import { IDbConnectionServer } from '../backendTypes'
import { GenericBinaryTranscoder } from '../serialization/transcoders'
import {
  buildDeleteQueries,
  buildInsertQuery,
  buildSelectQueriesFromUpdates,
  buildUpdateQueries,
  errorMessages,
} from './utils'
import {
  Connection,
  Cursor,
  FieldMeta,
  ISOLATION_READ_COMMITTED_READ_ONLY,
  Options as FirebirdOptions,
  Pool,
  Queryable,
  QueryResult,
  Transaction,
  createDatabase,
  isBinaryField,
} from './firebird/NodeFirebirdWrapper'

const log = rawLog.scope('firebird')

const D = FirebirdData

const firebirdContext = {
  getExecutionContext(): ExecutionContext {
    return null
  },
  logQuery(_query: string, _options: QueryLogOptions, _context: ExecutionContext): Promise<number | string> {
    return null
  },
}

interface FirebirdResult {
  rows: any[]
  columns: { name: string, type?: number }[]
  meta: FieldMeta[]
  arrayMode: boolean
  isSelect: boolean
}

interface FirebirdExecuteOptions {
  /** Return rows keyed by column position (c0, c1, ...) */
  rowsAsArray?: boolean
  /** Run on this connection or transaction instead of the pool */
  connection?: Queryable
  params?: any[]
  tabId?: number
  [key: string]: any
}

interface ReservedConnection {
  connection: Connection
  transaction: Transaction | null
}

// RDB$FIELDS.RDB$FIELD_TYPE codes
const FIELD_TYPES: Record<number, string> = {
  7: 'SMALLINT',
  8: 'INTEGER',
  9: 'QUAD',
  10: 'FLOAT',
  11: 'D_FLOAT',
  12: 'DATE',
  13: 'TIME',
  14: 'CHAR',
  16: 'BIGINT',
  23: 'BOOLEAN',
  24: 'DECFLOAT(16)',
  25: 'DECFLOAT(34)',
  26: 'INT128',
  27: 'DOUBLE PRECISION',
  28: 'TIME WITH TIME ZONE',
  29: 'TIMESTAMP WITH TIME ZONE',
  35: 'TIMESTAMP',
  37: 'VARCHAR',
  40: 'CSTRING',
  261: 'BLOB',
}

const INTEGER_TYPES = [7, 8, 16, 26]
const DEFAULT_PRECISION: Record<number, number> = { 7: 4, 8: 9, 16: 18, 26: 38 }

interface FieldTypeInfo {
  FIELD_TYPE?: number
  SUB_TYPE?: number
  FIELD_LENGTH?: number
  CHAR_LEN?: number
  PREC?: number
  SCALE?: number
  CHARSET_ID?: number
}

/** Human readable type name from RDB$FIELDS metadata, eg VARCHAR(255) or NUMERIC(5,2) */
export function firebirdTypeName(info: FieldTypeInfo): string {
  const type = Number(info.FIELD_TYPE)
  const subType = Number(info.SUB_TYPE ?? 0)
  const scale = Number(info.SCALE ?? 0)

  if (INTEGER_TYPES.includes(type) && (subType === 1 || subType === 2 || scale < 0)) {
    const precision = Number(info.PREC) || DEFAULT_PRECISION[type]
    return `${subType === 2 ? 'DECIMAL' : 'NUMERIC'}(${precision},${-scale})`
  }

  if (type === 14 || type === 37 || type === 40) {
    const length = info.CHAR_LEN ?? info.FIELD_LENGTH
    return `${FIELD_TYPES[type]}(${length})`
  }

  if (type === 261) {
    if (subType === 1) return 'BLOB SUB_TYPE TEXT'
    if (subType === 0) return 'BLOB SUB_TYPE BINARY'
    return `BLOB SUB_TYPE ${subType}`
  }

  return FIELD_TYPES[type] ?? `UNKNOWN(${type})`
}

function isBinaryType(info: FieldTypeInfo): boolean {
  const type = Number(info.FIELD_TYPE)
  if (type === 261) return Number(info.SUB_TYPE ?? 0) !== 1
  if (type === 14 || type === 37) return Number(info.CHARSET_ID) === 1
  return false
}

/** SQL string literal. Firebird only escapes single quotes. */
function literal(value: any): string {
  if (_.isNil(value)) return 'NULL'
  if (Buffer.isBuffer(value)) return `X'${value.toString('hex')}'`
  if (_.isTypedArray(value)) return `X'${Buffer.from(value as Uint8Array).toString('hex')}'`
  if (typeof value === 'number' || typeof value === 'bigint') return value.toString()
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE'
  if (value instanceof Date) return D.wrapLiteral(value as any)
  return `'${String(value).replaceAll("'", "''")}'`
}

function quoted(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`
}

/** Strips the leading DEFAULT keyword from RDB$DEFAULT_SOURCE */
function parseDefault(source: string | null | undefined): string | null {
  if (_.isNil(source)) return null
  return String(source).trim().replace(/^default\s+/i, '').trim()
}

function trimmed(value: any): string | null {
  return _.isNil(value) ? null : String(value).trim()
}

/** Decodes RDB$TRIGGERS.RDB$TRIGGER_TYPE for DML triggers */
function decodeTriggerType(type: number): { timing: string, manipulation: string } {
  const value = Number(type) + 1
  const timing = (value & 1) === 1 ? 'AFTER' : 'BEFORE'
  const actions = ['', 'INSERT', 'UPDATE', 'DELETE']
  let codes = value >> 1
  const manipulations = []
  for (let slot = 0; slot < 3; slot++) {
    const code = codes & 3
    if (code) manipulations.push(actions[code])
    codes = codes >> 2
  }
  return { timing, manipulation: manipulations.join(', ') }
}

const knex = knexlib({ client: Client_Firebird as typeof Client })

class FirebirdCursor extends BeeCursor {
  private connection: Connection | null = null
  private transaction: Transaction | null = null
  private cursor: Cursor | null = null
  private closed = false

  constructor(private pool: Pool, private query: string, private params: any[], chunkSize: number) {
    super(chunkSize)
  }

  get columns(): TableColumn[] | null {
    if (!this.cursor) return null
    return this.cursor.meta.map((m) => ({
      columnName: m.alias,
      dataType: '',
    }))
  }

  async start(): Promise<void> {
    this.connection = await this.pool.getConnection()
    try {
      this.transaction = await this.connection.transaction(ISOLATION_READ_COMMITTED_READ_ONLY)
      try {
        this.cursor = await this.transaction.openCursor(this.query, this.params)
      } catch {
        // the statement may write (eg EXECUTE PROCEDURE), retry read/write
        await this.transaction.rollback()
        this.transaction = await this.connection.transaction()
        this.cursor = await this.transaction.openCursor(this.query, this.params)
      }
    } catch (err) {
      await this.cleanup(false)
      throw err
    }
  }

  async read(): Promise<any[][]> {
    if (!this.cursor || this.closed) return []
    const rows = await this.cursor.fetch(this.chunkSize)
    if (this.cursor.done && rows.length < this.chunkSize) {
      // reading finished, free the connection early
      await this.cleanup(true)
    }
    return rows
  }

  async cancel(): Promise<void> {
    await this.cleanup(false)
  }

  private async cleanup(commit: boolean) {
    if (this.closed) return
    this.closed = true
    try {
      await this.cursor?.close()
    } catch (e) {
      log.warn('Unable to close firebird cursor', e)
    }
    try {
      if (this.transaction && !this.transaction.isFinished) {
        if (commit) await this.transaction.commit()
        else await this.transaction.rollback()
      }
    } catch (e) {
      log.warn('Unable to finish firebird cursor transaction', e)
    }
    this.connection?.release()
    this.connection = null
  }
}

export class FirebirdClient extends BasicDatabaseClient<FirebirdResult, ReservedConnection> {
  pool: Pool
  version: { versionString: string, major: number } = { versionString: '', major: 0 }
  transcoders = [GenericBinaryTranscoder]

  constructor(server: IDbConnectionServer, database: IDbConnectionDatabase) {
    super(knex, firebirdContext, server, database)
    this.dialect = 'generic'
    this.readOnlyMode = server?.config?.readOnlyMode || false
    this.createUpsertFunc = this.createUpsertSQL
  }

  // Connection *****************************************************************

  private connectionOptions(databasePath: string = this.db): FirebirdOptions {
    const config = this.server.config
    const useTunnel = !!config.ssh && !!config.localHost
    return {
      host: useTunnel ? config.localHost : (config.host || 'localhost'),
      port: (useTunnel ? config.localPort : config.port) || 3050,
      database: databasePath,
      user: config.user || undefined,
      password: config.password || undefined,
      lowercase_keys: false,
      blobAsText: true,
      encoding: 'UTF8',
    }
  }

  async connect(signal?: AbortSignal): Promise<void> {
    await super.connect(signal)

    const maxConnections = BksConfig.db.firebird?.maxConnections || 5
    this.pool = new Pool(maxConnections, this.connectionOptions())

    try {
      const { rows } = await this.pool.query(
        "SELECT rdb$get_context('SYSTEM', 'ENGINE_VERSION') AS VERSION FROM RDB$DATABASE"
      )
      const versionString = trimmed(rows[0]?.VERSION) || ''
      this.version = { versionString, major: Number(versionString.split('.')[0]) || 0 }
    } catch (err) {
      await this.pool.destroy()
      this.pool = null
      throw err
    }
  }

  async disconnect(): Promise<void> {
    for (const tabId of [...this.reservedConnections.keys()]) {
      await this.releaseConnection(tabId)
    }
    await this.pool?.destroy()
    this.pool = null
    await super.disconnect()
  }

  async versionString(): Promise<string> {
    return this.version.versionString
  }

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

  getBuilder(table: string, _schema?: string): FirebirdChangeBuilder {
    return new FirebirdChangeBuilder(table)
  }

  wrapIdentifier(value: string): string {
    return D.wrapIdentifier(value)
  }

  /** Matches a catalog name column against a name as typed or as Firebird folds it (upper case) */
  private nameIs(column: string, name: string): string {
    const values = _.uniq([name, name.toUpperCase()]).map(literal)
    return `TRIM(${column}) IN (${values.join(', ')})`
  }

  private get hasPackages(): boolean {
    return this.version.major >= 3
  }

  // Query execution ************************************************************

  protected async rawExecuteQuery(q: string, options: FirebirdExecuteOptions): Promise<FirebirdResult | FirebirdResult[]> {
    const runner = this.resolveRunner(options)
    const arrayMode = !!options.rowsAsArray

    const run = async (sql: string): Promise<FirebirdResult> => {
      log.debug('RUNNING', sql)
      const result: QueryResult = await runner.query(sql, options.params || [], arrayMode)
      return {
        rows: result.rows,
        meta: result.meta,
        columns: result.meta.map((m) => ({ name: m.alias, type: m.type })),
        arrayMode,
        isSelect: result.isSelect,
      }
    }

    if (options.multiple) {
      const statements: IdentifyResult[] = options.statements?.length
        ? options.statements
        : this.identifyCommands(q)
      const results: FirebirdResult[] = []
      for (const statement of statements) {
        results.push(await run(statement.text))
      }
      return results
    }

    return await run(q)
  }

  private resolveRunner(options: FirebirdExecuteOptions): Queryable {
    if (options.connection) return options.connection
    if (!_.isNil(options.tabId) && this.reservedConnections.has(options.tabId)) {
      const reserved = this.reservedConnections.get(options.tabId)
      return reserved.transaction ?? reserved.connection
    }
    if (!this.pool) throw new Error('Not connected to a Firebird database')
    return this.pool
  }

  async executeQuery(queryText: string, options: FirebirdExecuteOptions = {}): Promise<NgQueryResult[]> {
    const commands = this.identifyCommands(queryText)
    const results: NgQueryResult[] = []

    for (const command of commands) {
      if (command.executionType === 'TRANSACTION') {
        if (!_.isNil(options.tabId) && this.reservedConnections.has(options.tabId)) {
          switch (command.type) {
            case 'BEGIN_TRANSACTION':
              await this.startTransaction(options.tabId)
              break
            case 'COMMIT':
              await this.commitTransaction(options.tabId)
              break
            case 'ROLLBACK':
              await this.rollbackTransaction(options.tabId)
              break
          }
        }
        // statements run in their own transaction otherwise
        continue
      }

      const result = await this.driverExecuteSingle(command.text, { ...options })
      results.push(this.parseResult(result, command, !!options.rowsAsArray))
    }

    return results
  }

  private parseResult(result: FirebirdResult, command: IdentifyResult, rowsAsArray: boolean): NgQueryResult {
    const fields = result.meta.map((m, idx) => ({
      id: rowsAsArray ? `c${idx}` : m.alias,
      name: m.alias,
    }))
    const ids = fields.map((f) => f.id)
    const rows = rowsAsArray ? result.rows.map((row) => _.zipObject(ids, row)) : result.rows
    return {
      command: command?.type || (result.isSelect ? 'SELECT' : undefined),
      rows,
      fields,
      rowCount: rows.length,
      affectedRows: undefined,
      text: command?.text,
    }
  }

  async query(queryText: string, tabId?: number, _options?: any): Promise<CancelableQuery> {
    let running: Connection | null = null
    let canceled = false
    let rejectCancel: (err: Error) => void = null
    const cancelPromise = new Promise<never>((_resolve, reject) => {
      rejectCancel = reject
    })
    cancelPromise.catch(() => { /* handled through the race below */ })

    return {
      execute: async (): Promise<NgQueryResult[]> => {
        const reserved = !_.isNil(tabId) && this.reservedConnections.has(tabId)
        running = reserved ? this.reservedConnections.get(tabId).connection : await this.pool.getConnection()
        const connection = running

        const work = this.executeQuery(queryText, {
          rowsAsArray: true,
          tabId,
          connection: reserved ? undefined : connection,
        })
        // only hand the connection back once the work has settled, even when canceled
        const settled = work.then(() => undefined, () => undefined)
        if (!reserved) settled.then(() => connection.release())

        try {
          return await Promise.race([work, cancelPromise])
        } catch (err) {
          if (canceled) {
            err.sqlectronError = 'CANCELED_BY_USER'
          }
          throw err
        } finally {
          running = null
        }
      },
      cancel: async (): Promise<void> => {
        if (!running) {
          throw new Error('Query not ready to be canceled')
        }
        canceled = true
        running.cancel()
        const err: any = new Error(errors.CANCELED_BY_USER.message)
        err.code = errors.CANCELED_BY_USER.code
        rejectCancel(err)
      },
    }
  }

  // Listing ********************************************************************

  async listTables(_filter?: FilterOptions): Promise<TableOrView[]> {
    const sql = `
      SELECT TRIM(RDB$RELATION_NAME) AS NAME
      FROM RDB$RELATIONS
      WHERE COALESCE(RDB$SYSTEM_FLAG, 0) = 0
        AND RDB$VIEW_BLR IS NULL
      ORDER BY RDB$RELATION_NAME
    `
    const { rows } = await this.driverExecuteSingle(sql)
    return rows.map((row) => ({ name: row.NAME, entityType: 'table' as const }))
  }

  async listViews(_filter?: FilterOptions): Promise<TableOrView[]> {
    const sql = `
      SELECT TRIM(RDB$RELATION_NAME) AS NAME
      FROM RDB$RELATIONS
      WHERE COALESCE(RDB$SYSTEM_FLAG, 0) = 0
        AND RDB$VIEW_BLR IS NOT NULL
      ORDER BY RDB$RELATION_NAME
    `
    const { rows } = await this.driverExecuteSingle(sql)
    return rows.map((row) => ({ name: row.NAME, entityType: 'view' as const }))
  }

  async listMaterializedViews(_filter?: FilterOptions): Promise<TableOrView[]> {
    return []
  }

  async listMaterializedViewColumns(_table: string, _schema?: string): Promise<TableColumn[]> {
    return []
  }

  async listRoutines(_filter?: FilterOptions): Promise<Routine[]> {
    const pkg = (alias: string) => this.hasPackages ? `TRIM(${alias}.RDB$PACKAGE_NAME)` : 'CAST(NULL AS VARCHAR(63))'
    const key = (name: string, packageName: string | null) => `${packageName ?? ''}.${name}`

    const procedures = await this.driverExecuteSingle(`
      SELECT p.RDB$PROCEDURE_ID AS ID, TRIM(p.RDB$PROCEDURE_NAME) AS NAME, ${pkg('p')} AS PKG
      FROM RDB$PROCEDURES p
      ORDER BY p.RDB$PROCEDURE_ID
    `)
    const procedureParams = await this.driverExecuteSingle(`
      SELECT TRIM(pp.RDB$PROCEDURE_NAME) AS ROUTINE_NAME, ${pkg('pp')} AS PKG,
        TRIM(pp.RDB$PARAMETER_NAME) AS NAME, pp.RDB$PARAMETER_TYPE AS PARAM_TYPE
      FROM RDB$PROCEDURE_PARAMETERS pp
      ORDER BY pp.RDB$PROCEDURE_NAME, pp.RDB$PARAMETER_TYPE, pp.RDB$PARAMETER_NUMBER
    `)
    const paramsByProcedure = _.groupBy(procedureParams.rows, (r) => key(r.ROUTINE_NAME, r.PKG))

    const routines: Routine[] = procedures.rows.map((row) => ({
      id: String(row.ID),
      name: row.NAME,
      type: 'procedure' as RoutineType,
      returnType: null,
      entityType: 'routine' as const,
      routineParams: (paramsByProcedure[key(row.NAME, row.PKG)] || []).map((p) => ({
        name: p.NAME,
        type: Number(p.PARAM_TYPE) === 0 ? 'in' : 'out',
      })),
    }))

    if (this.hasPackages) {
      const functions = await this.driverExecuteSingle(`
        SELECT f.RDB$FUNCTION_ID AS ID, TRIM(f.RDB$FUNCTION_NAME) AS NAME, TRIM(f.RDB$PACKAGE_NAME) AS PKG,
          COALESCE(f.RDB$RETURN_ARGUMENT, 0) AS RETURN_ARG
        FROM RDB$FUNCTIONS f
        ORDER BY f.RDB$FUNCTION_ID
      `)
      const args = await this.driverExecuteSingle(`
        SELECT TRIM(a.RDB$FUNCTION_NAME) AS ROUTINE_NAME, TRIM(a.RDB$PACKAGE_NAME) AS PKG,
          TRIM(a.RDB$ARGUMENT_NAME) AS NAME, a.RDB$ARGUMENT_POSITION AS POS,
          COALESCE(fld.RDB$FIELD_TYPE, a.RDB$FIELD_TYPE) AS FIELD_TYPE,
          COALESCE(fld.RDB$FIELD_SUB_TYPE, a.RDB$FIELD_SUB_TYPE) AS SUB_TYPE,
          COALESCE(fld.RDB$FIELD_LENGTH, a.RDB$FIELD_LENGTH) AS FIELD_LENGTH,
          COALESCE(fld.RDB$CHARACTER_LENGTH, a.RDB$CHARACTER_LENGTH) AS CHAR_LEN,
          COALESCE(fld.RDB$FIELD_PRECISION, a.RDB$FIELD_PRECISION) AS PREC,
          COALESCE(fld.RDB$FIELD_SCALE, a.RDB$FIELD_SCALE) AS SCALE
        FROM RDB$FUNCTION_ARGUMENTS a
        LEFT JOIN RDB$FIELDS fld ON fld.RDB$FIELD_NAME = a.RDB$FIELD_SOURCE
        ORDER BY a.RDB$FUNCTION_NAME, a.RDB$ARGUMENT_POSITION
      `)
      const argsByFunction = _.groupBy(args.rows, (r) => key(r.ROUTINE_NAME, r.PKG))

      functions.rows.forEach((row) => {
        const fnArgs = argsByFunction[key(row.NAME, row.PKG)] || []
        const returnArg = fnArgs.find((a) => Number(a.POS) === Number(row.RETURN_ARG))
        const typeName = returnArg?.FIELD_TYPE ? firebirdTypeName(returnArg) : null
        routines.push({
          id: String(row.ID),
          name: row.NAME,
          type: 'function',
          // the return type without its length, eg VARCHAR
          returnType: typeName ? typeName.replace(/\(.*\)$/, '') : null,
          returnTypeLength: returnArg?.CHAR_LEN ? Number(returnArg.CHAR_LEN) : undefined,
          entityType: 'routine',
          routineParams: fnArgs
            .filter((a) => a !== returnArg)
            .map((a) => ({
              name: a.NAME,
              type: 'in',
            })),
        })
      })
    }

    return routines
  }

  async listTableColumns(table?: string, _schema?: string): Promise<ExtendedTableColumn[]> {
    const identity = this.hasPackages ? 'rf.RDB$IDENTITY_TYPE' : 'CAST(NULL AS SMALLINT)'
    const sql = `
      SELECT
        TRIM(rf.RDB$RELATION_NAME) AS TABLE_NAME,
        TRIM(rf.RDB$FIELD_NAME) AS COLUMN_NAME,
        rf.RDB$FIELD_POSITION AS POS,
        rf.RDB$NULL_FLAG AS NULL_FLAG,
        f.RDB$NULL_FLAG AS DOMAIN_NULL_FLAG,
        rf.RDB$DEFAULT_SOURCE AS DEFAULT_SOURCE,
        f.RDB$DEFAULT_SOURCE AS DOMAIN_DEFAULT_SOURCE,
        f.RDB$COMPUTED_SOURCE AS COMPUTED_SOURCE,
        f.RDB$FIELD_TYPE AS FIELD_TYPE,
        f.RDB$FIELD_SUB_TYPE AS SUB_TYPE,
        f.RDB$FIELD_LENGTH AS FIELD_LENGTH,
        f.RDB$CHARACTER_LENGTH AS CHAR_LEN,
        f.RDB$FIELD_PRECISION AS PREC,
        f.RDB$FIELD_SCALE AS SCALE,
        f.RDB$CHARACTER_SET_ID AS CHARSET_ID,
        ${identity} AS IDENTITY_TYPE,
        rf.RDB$DESCRIPTION AS DESCRIPTION
      FROM RDB$RELATION_FIELDS rf
      JOIN RDB$FIELDS f ON f.RDB$FIELD_NAME = rf.RDB$FIELD_SOURCE
      JOIN RDB$RELATIONS r ON r.RDB$RELATION_NAME = rf.RDB$RELATION_NAME
      WHERE COALESCE(r.RDB$SYSTEM_FLAG, 0) = 0
        ${table ? `AND ${this.nameIs('rf.RDB$RELATION_NAME', table)}` : ''}
      ORDER BY rf.RDB$RELATION_NAME, rf.RDB$FIELD_POSITION
    `
    const { rows } = await this.driverExecuteSingle(sql)

    return rows.map((row) => {
      const defaultSource = parseDefault(row.DEFAULT_SOURCE) ?? parseDefault(row.DOMAIN_DEFAULT_SOURCE)
      return {
        tableName: row.TABLE_NAME,
        columnName: row.COLUMN_NAME,
        dataType: firebirdTypeName(row),
        ordinalPosition: Number(row.POS),
        nullable: Number(row.NULL_FLAG) !== 1 && Number(row.DOMAIN_NULL_FLAG) !== 1,
        hasDefault: !_.isNil(defaultSource),
        defaultValue: defaultSource,
        generated: !_.isNil(row.COMPUTED_SOURCE),
        generationExpression: trimmed(row.COMPUTED_SOURCE) ?? undefined,
        comment: trimmed(row.DESCRIPTION) ?? undefined,
        extra: _.isNil(row.IDENTITY_TYPE)
          ? undefined
          : `GENERATED ${Number(row.IDENTITY_TYPE) === 0 ? 'ALWAYS' : 'BY DEFAULT'} AS IDENTITY`,
        bksField: this.parseTableColumn(row),
      }
    })
  }

  async listTableTriggers(table: string, _schema?: string): Promise<TableTrigger[]> {
    const sql = `
      SELECT TRIM(RDB$TRIGGER_NAME) AS NAME, TRIM(RDB$RELATION_NAME) AS TABLE_NAME,
        RDB$TRIGGER_TYPE AS TRIGGER_TYPE, RDB$TRIGGER_SOURCE AS SOURCE,
        RDB$TRIGGER_INACTIVE AS INACTIVE
      FROM RDB$TRIGGERS
      WHERE COALESCE(RDB$SYSTEM_FLAG, 0) = 0
        AND ${this.nameIs('RDB$RELATION_NAME', table)}
      ORDER BY RDB$TRIGGER_SEQUENCE, RDB$TRIGGER_NAME
    `
    const { rows } = await this.driverExecuteSingle(sql)
    return rows.map((row) => {
      const { timing, manipulation } = decodeTriggerType(row.TRIGGER_TYPE)
      return {
        name: row.NAME,
        timing,
        manipulation,
        action: trimmed(row.SOURCE),
        condition: null,
        table: row.TABLE_NAME,
      }
    })
  }

  async listTableIndexes(table: string, _schema?: string): Promise<TableIndex[]> {
    const sql = `
      SELECT
        TRIM(i.RDB$INDEX_NAME) AS INDEX_NAME,
        TRIM(i.RDB$RELATION_NAME) AS TABLE_NAME,
        i.RDB$INDEX_ID AS INDEX_ID,
        i.RDB$UNIQUE_FLAG AS UNIQUE_FLAG,
        i.RDB$INDEX_TYPE AS INDEX_TYPE,
        TRIM(s.RDB$FIELD_NAME) AS COLUMN_NAME,
        s.RDB$FIELD_POSITION AS POS,
        TRIM(rc.RDB$CONSTRAINT_TYPE) AS CONSTRAINT_TYPE
      FROM RDB$INDICES i
      JOIN RDB$INDEX_SEGMENTS s ON s.RDB$INDEX_NAME = i.RDB$INDEX_NAME
      LEFT JOIN RDB$RELATION_CONSTRAINTS rc ON rc.RDB$INDEX_NAME = i.RDB$INDEX_NAME
      WHERE ${this.nameIs('i.RDB$RELATION_NAME', table)}
      ORDER BY i.RDB$INDEX_ID, i.RDB$INDEX_NAME, s.RDB$FIELD_POSITION
    `
    const { rows } = await this.driverExecuteSingle(sql)
    const grouped = _.groupBy(rows, 'INDEX_NAME')

    return Object.keys(grouped).map((name) => {
      const segments = grouped[name]
      const first = segments[0]
      return {
        id: String(first.INDEX_ID),
        table: first.TABLE_NAME,
        schema: undefined,
        name,
        unique: Number(first.UNIQUE_FLAG) === 1 || first.CONSTRAINT_TYPE === 'PRIMARY KEY',
        primary: first.CONSTRAINT_TYPE === 'PRIMARY KEY',
        columns: _.sortBy(segments, (s) => Number(s.POS)).map((s) => ({
          name: s.COLUMN_NAME,
          order: Number(first.INDEX_TYPE) === 1 ? 'DESC' : 'ASC',
        })),
      }
    })
  }

  async listSchemas(_filter?: SchemaFilterOptions): Promise<string[]> {
    return []
  }

  async listDatabases(_filter?: DatabaseFilterOptions): Promise<string[]> {
    return [this.db]
  }

  async getPrimaryKeys(table: string, _schema?: string): Promise<PrimaryKeyColumn[]> {
    const sql = `
      SELECT TRIM(s.RDB$FIELD_NAME) AS COLUMN_NAME, s.RDB$FIELD_POSITION AS POS
      FROM RDB$RELATION_CONSTRAINTS rc
      JOIN RDB$INDEX_SEGMENTS s ON s.RDB$INDEX_NAME = rc.RDB$INDEX_NAME
      WHERE rc.RDB$CONSTRAINT_TYPE = 'PRIMARY KEY'
        AND ${this.nameIs('rc.RDB$RELATION_NAME', table)}
      ORDER BY s.RDB$FIELD_POSITION
    `
    const { rows } = await this.driverExecuteSingle(sql)
    return rows.map((row) => ({
      columnName: row.COLUMN_NAME,
      position: Number(row.POS) + 1,
    }))
  }

  async getPrimaryKey(table: string, schema?: string): Promise<string | null> {
    const keys = await this.getPrimaryKeys(table, schema)
    return keys.length === 1 ? keys[0].columnName : null
  }

  private foreignKeySql(where: string): string {
    return `
      SELECT
        TRIM(rc.RDB$CONSTRAINT_NAME) AS CONSTRAINT_NAME,
        TRIM(rc.RDB$RELATION_NAME) AS FROM_TABLE,
        TRIM(fs.RDB$FIELD_NAME) AS FROM_COLUMN,
        TRIM(pk.RDB$RELATION_NAME) AS TO_TABLE,
        TRIM(ps.RDB$FIELD_NAME) AS TO_COLUMN,
        fs.RDB$FIELD_POSITION AS ORDINAL_POSITION,
        TRIM(ref.RDB$UPDATE_RULE) AS ON_UPDATE,
        TRIM(ref.RDB$DELETE_RULE) AS ON_DELETE
      FROM RDB$RELATION_CONSTRAINTS rc
      JOIN RDB$REF_CONSTRAINTS ref ON ref.RDB$CONSTRAINT_NAME = rc.RDB$CONSTRAINT_NAME
      JOIN RDB$RELATION_CONSTRAINTS pk ON pk.RDB$CONSTRAINT_NAME = ref.RDB$CONST_NAME_UQ
      JOIN RDB$INDEX_SEGMENTS fs ON fs.RDB$INDEX_NAME = rc.RDB$INDEX_NAME
      JOIN RDB$INDEX_SEGMENTS ps ON ps.RDB$INDEX_NAME = pk.RDB$INDEX_NAME
        AND ps.RDB$FIELD_POSITION = fs.RDB$FIELD_POSITION
      WHERE rc.RDB$CONSTRAINT_TYPE = 'FOREIGN KEY'
        AND ${where}
      ORDER BY rc.RDB$CONSTRAINT_NAME, fs.RDB$FIELD_POSITION
    `
  }

  protected parseForeignKeyRow(row: any): ForeignKeyRow {
    return {
      constraintName: row.CONSTRAINT_NAME ?? undefined,
      fromSchema: '',
      fromTable: row.FROM_TABLE,
      fromColumn: row.FROM_COLUMN,
      toSchema: '',
      toTable: row.TO_TABLE,
      toColumn: row.TO_COLUMN,
      ordinalPosition: _.isNil(row.ORDINAL_POSITION) ? undefined : Number(row.ORDINAL_POSITION) + 1,
      onUpdate: row.ON_UPDATE ?? undefined,
      onDelete: row.ON_DELETE ?? undefined,
    }
  }

  async getOutgoingKeys(table: string, _schema?: string): Promise<TableKey[]> {
    const { rows } = await this.driverExecuteSingle(this.foreignKeySql(this.nameIs('rc.RDB$RELATION_NAME', table)))
    return this.parseForeignKeys(rows)
  }

  async getIncomingKeys(table: string, _schema?: string): Promise<TableKey[]> {
    const { rows } = await this.driverExecuteSingle(this.foreignKeySql(this.nameIs('pk.RDB$RELATION_NAME', table)))
    return this.parseForeignKeys(rows)
  }

  async getTableReferences(table: string, _schema?: string): Promise<string[]> {
    const keys = await this.getOutgoingKeys(table)
    return _.uniq(keys.map((k) => k.toTable))
  }

  async getTableProperties(table: string, schema?: string): Promise<TableProperties | null> {
    const [indexes, relations, triggers, description] = await Promise.all([
      this.listTableIndexes(table, schema),
      this.getTableKeys(table, schema),
      this.listTableTriggers(table, schema),
      this.getTableDescription(table),
    ])
    return { indexes, relations, triggers, description }
  }

  private async getTableDescription(table: string): Promise<string | null> {
    const { rows } = await this.driverExecuteSingle(`
      SELECT RDB$DESCRIPTION AS DESCRIPTION FROM RDB$RELATIONS
      WHERE ${this.nameIs('RDB$RELATION_NAME', table)}
    `)
    return trimmed(rows[0]?.DESCRIPTION)
  }

  async getQuerySelectTop(table: string, limit: number, _schema?: string): Promise<string> {
    return `SELECT FIRST ${Number(limit)} * FROM ${this.wrapIdentifier(table)}`
  }

  // Table data *****************************************************************

  private buildFilterString(filters: string | TableFilter[]): string {
    if (_.isString(filters)) return filters.trim() ? `WHERE ${filters}` : ''
    if (!filters?.length) return ''

    const clauses = filters.map((item) => {
      const field = this.wrapIdentifier(item.field)
      const type = item.type.toUpperCase()
      if (item.type.includes('is')) return `${field} ${type} NULL`
      if (_.isArray(item.value)) {
        return `${field} ${type} (${item.value.map(literal).join(',')})`
      }
      return `${field} ${type} ${literal(item.value)}`
    })
    return `WHERE ${joinFilters(clauses, filters)}`
  }

  private buildOrderBy(orderBy: OrderBy[]): string {
    if (!orderBy?.length) return ''
    return 'ORDER BY ' + orderBy.map((item) => {
      if (_.isObject(item)) return `${this.wrapIdentifier(item.field)} ${item.dir.toUpperCase()}`
      return this.wrapIdentifier(item)
    }).join(', ')
  }

  private buildSelect(table: string, offset: number | null, limit: number | null, orderBy: OrderBy[], filters: string | TableFilter[], selects: string[] = ['*']): string {
    const first = _.isNumber(limit) ? `FIRST ${limit}` : ''
    const skip = _.isNumber(offset) ? `SKIP ${offset}` : ''
    const columns = (selects?.length ? selects : ['*']).map((s) => this.wrapIdentifier(s)).join(', ')
    return [
      'SELECT',
      first,
      skip,
      columns,
      'FROM',
      this.wrapIdentifier(table),
      this.buildFilterString(filters),
      this.buildOrderBy(orderBy),
    ].filter((p) => !!p).join(' ')
  }

  async selectTopSql(table: string, offset: number, limit: number, orderBy: OrderBy[], filters: string | TableFilter[], _schema?: string, selects: string[] = ['*']): Promise<string> {
    return this.buildSelect(table, offset, limit, orderBy, filters, selects)
  }

  async selectTop(table: string, offset: number, limit: number, orderBy: OrderBy[], filters: string | TableFilter[], schema?: string, selects: string[] = ['*']): Promise<TableResult> {
    const sql = await this.selectTopSql(table, offset, limit, orderBy, filters, schema, selects)
    const result = await this.driverExecuteSingle(sql)
    const fields = this.parseQueryResultColumns(result)
    const rows = await this.serializeQueryResult(result, fields)
    return { result: rows, fields }
  }

  async selectTopStream(table: string, orderBy: OrderBy[], filters: string | TableFilter[], chunkSize: number, schema?: string): Promise<StreamResults> {
    const sql = this.buildSelect(table, null, null, orderBy, filters)
    const columns = await this.listTableColumns(table, schema)
    const totalRows = await this.getTableLength(table, schema, filters)
    return {
      totalRows,
      columns,
      cursor: new FirebirdCursor(this.pool, sql, [], chunkSize),
    }
  }

  async queryStream(query: string, chunkSize: number): Promise<StreamResults> {
    const statements = this.readOnlyCheck(query, {})
    const sql = statements.length === 1 ? statements[0].text : query
    return {
      cursor: new FirebirdCursor(this.pool, sql, [], chunkSize),
    }
  }

  async getTableLength(table: string, _schema?: string, filters: string | TableFilter[] = []): Promise<number> {
    const sql = `SELECT COUNT(*) AS TOTAL FROM ${this.wrapIdentifier(table)} ${this.buildFilterString(filters)}`
    const { rows } = await this.driverExecuteSingle(sql)
    return Number(rows[0]?.TOTAL ?? 0)
  }

  async getFilteredDataCount(table: string, _schema: string | null, filter: string): Promise<string> {
    try {
      return String(await this.getTableLength(table, null, filter))
    } catch (err) {
      log.error(err)
      return ''
    }
  }

  // Changes ********************************************************************

  createUpsertSQL({ name: tableName }: DatabaseEntity, data: { [key: string]: any }[], primaryKeys: string[]): string {
    const columns = _.uniq([...primaryKeys, ...Object.keys(data[0])])
    const others = columns.filter((c) => !primaryKeys.includes(c))

    const selects = data.map((row, idx) => {
      const values = columns.map((c) => idx === 0 ? `${literal(row[c])} AS ${quoted(c)}` : literal(row[c]))
      return `SELECT ${values.join(', ')} FROM RDB$DATABASE`
    }).join(' UNION ALL ')

    const on = primaryKeys.map((pk) => `target.${quoted(pk)} = source.${quoted(pk)}`).join(' AND ')
    const matched = others.length
      ? `WHEN MATCHED THEN UPDATE SET ${others.map((c) => `${quoted(c)} = source.${quoted(c)}`).join(', ')}`
      : ''

    return [
      `MERGE INTO ${quoted(tableName)} AS target`,
      `USING (${selects}) AS source`,
      `ON (${on})`,
      matched,
      `WHEN NOT MATCHED THEN INSERT (${columns.map(quoted).join(', ')})`,
      `VALUES (${columns.map((c) => `source.${quoted(c)}`).join(', ')});`,
    ].filter((p) => !!p).join('\n')
  }

  async executeApplyChanges(changes: TableChanges, tabId?: number): Promise<TableUpdateResult[]> {
    let statements: string[] = []

    if (changes.inserts?.length) {
      for (const insert of changes.inserts) {
        const columns = await this.listTableColumns(insert.table)
        statements.push(buildInsertQuery(this.knex, { ...insert, schema: undefined }, { columns }))
      }
    }
    if (changes.updates?.length) {
      statements = statements.concat(buildUpdateQueries(this.knex, changes.updates.map((u) => ({ ...u, schema: undefined }))))
    }
    if (changes.deletes?.length) {
      statements = statements.concat(buildDeleteQueries(this.knex, changes.deletes.map((d) => ({ ...d, schema: undefined }))))
    }

    const reserved = !_.isNil(tabId) && this.reservedConnections.has(tabId)
      ? this.reservedConnections.get(tabId)
      : null

    const run = async (runner: Queryable) => {
      for (const sql of statements) {
        await this.driverExecuteSingle(sql, { connection: runner })
      }
      const results = []
      if (changes.updates?.length) {
        const selects = buildSelectQueriesFromUpdates(this.knex, changes.updates.map((u) => ({ ...u, schema: undefined })))
        for (const sql of selects) {
          const { rows } = await this.driverExecuteSingle(sql, { connection: runner })
          if (rows[0]) results.push(rows[0])
        }
      }
      return results
    }

    if (reserved) {
      return await run(reserved.transaction ?? reserved.connection)
    }

    const connection = await this.pool.getConnection()
    try {
      const tx = await connection.transaction()
      try {
        const results = await run(tx)
        await tx.commit()
        return results
      } catch (err) {
        await tx.rollback().catch(() => { /* keep the original error */ })
        throw err
      }
    } finally {
      connection.release()
    }
  }

  async setTableDescription(table: string, description: string, _schema?: string): Promise<string> {
    const sql = `COMMENT ON TABLE ${this.wrapIdentifier(table)} IS ${literal(description)}`
    await this.driverExecuteSingle(sql)
    return description
  }

  async setElementNameSql(_elementName: string, _newElementName: string, _typeOfElement: DatabaseElement, _schema?: string): Promise<string> {
    // Firebird can't rename tables or views, and has no schemas
    return ''
  }

  async dropElement(elementName: string, typeOfElement: DatabaseElement, _schema?: string): Promise<void> {
    const sql = `DROP ${typeOfElement} ${this.wrapIdentifier(elementName)}`
    await this.driverExecuteSingle(sql)
  }

  async truncateElementSql(elementName: string, typeOfElement: DatabaseElement, _schema?: string): Promise<string> {
    if (typeOfElement !== DatabaseElement.TABLE) return ''
    // Firebird has no TRUNCATE
    return `DELETE FROM ${this.wrapIdentifier(elementName)}`
  }

  async truncateAllTables(_schema?: string): Promise<void> {
    const tables = await this.listTables()
    for (const table of tables) {
      await this.driverExecuteSingle(`DELETE FROM ${this.wrapIdentifier(table.name)}`)
    }
  }

  async duplicateTableSql(tableName: string, duplicateTableName: string, _schema?: string): Promise<string> {
    const create = await this.buildTableCreateScript(tableName, duplicateTableName, false)
    return `${create};\nINSERT INTO ${this.wrapIdentifier(duplicateTableName)} SELECT * FROM ${this.wrapIdentifier(tableName)};`
  }

  async duplicateTable(tableName: string, duplicateTableName: string, schema?: string): Promise<void> {
    if (this.readOnlyMode) throw new Error(errorMessages.readOnly)
    const sql = await this.duplicateTableSql(tableName, duplicateTableName, schema)
    for (const statement of this.identifyCommands(sql)) {
      await this.driverExecuteSingle(statement.text)
    }
  }

  // Create structure ***********************************************************

  async listCharsets(): Promise<string[]> {
    const { rows } = await this.driverExecuteSingle(
      'SELECT TRIM(RDB$CHARACTER_SET_NAME) AS NAME FROM RDB$CHARACTER_SETS ORDER BY RDB$CHARACTER_SET_NAME'
    )
    return rows.map((r) => r.NAME)
  }

  async getDefaultCharset(): Promise<string> {
    const { rows } = await this.driverExecuteSingle(
      'SELECT TRIM(RDB$CHARACTER_SET_NAME) AS NAME FROM RDB$DATABASE'
    )
    return rows[0]?.NAME || 'NONE'
  }

  async listCollations(_charset: string): Promise<string[]> {
    return []
  }

  private databasePathFor(name: string): string {
    if (name.includes('/') || name.includes('\\')) return name
    const current = this.db || ''
    const lib = current.includes('\\') && !current.includes('/') ? path.win32 : path.posix
    const fileName = lib.extname(name) ? name : `${name}.fdb`
    const dir = lib.dirname(current)
    return dir && dir !== '.' ? lib.join(dir, fileName) : fileName
  }

  async createDatabase(databaseName: string, charset: string, _collation: string): Promise<string> {
    if (this.readOnlyMode) throw new Error(errorMessages.readOnly)
    const databasePath = this.databasePathFor(databaseName)
    const options = this.connectionOptions(databasePath)
    const knownCharsets = ['UTF8', 'NONE', 'ISO8859_1', 'WIN1252', 'ASCII']
    if (charset && knownCharsets.includes(charset.toUpperCase())) {
      options.encoding = charset.toUpperCase() as FirebirdOptions['encoding']
    }
    await createDatabase(options)
    return databasePath
  }

  async createDatabaseSQL(): Promise<string> {
    return `CREATE DATABASE '${this.databasePathFor('new_database')}' DEFAULT CHARACTER SET UTF8`
  }

  private async buildTableCreateScript(table: string, newName: string = table, namedConstraints = true): Promise<string> {
    const columns = await this.listTableColumns(table)
    if (!columns.length) throw new Error(`Table ${table} not found`)
    const pks = await this.getPrimaryKeys(table)

    const columnSql = columns.map((c) => {
      const parts = [this.wrapIdentifier(c.columnName)]
      if (c.generated && c.generationExpression) {
        parts.push(`COMPUTED BY ${c.generationExpression}`)
        return '  ' + parts.join(' ')
      }
      parts.push(c.dataType)
      if (c.extra) parts.push(c.extra)
      if (c.hasDefault) parts.push(`DEFAULT ${c.defaultValue}`)
      if (!c.nullable) parts.push('NOT NULL')
      return '  ' + parts.join(' ')
    })

    if (pks.length) {
      const pkColumns = pks.map((pk) => this.wrapIdentifier(pk.columnName)).join(', ')
      const name = namedConstraints ? `CONSTRAINT ${this.wrapIdentifier(`PK_${newName}`)} ` : ''
      columnSql.push(`  ${name}PRIMARY KEY (${pkColumns})`)
    }

    return `CREATE TABLE ${this.wrapIdentifier(newName)} (\n${columnSql.join(',\n')}\n)`
  }

  async getTableCreateScript(table: string, _schema?: string): Promise<string> {
    return `${await this.buildTableCreateScript(table)};`
  }

  async getViewCreateScript(view: string, _schema?: string): Promise<string[]> {
    const { rows } = await this.driverExecuteSingle(`
      SELECT TRIM(RDB$RELATION_NAME) AS NAME, RDB$VIEW_SOURCE AS SOURCE
      FROM RDB$RELATIONS
      WHERE ${this.nameIs('RDB$RELATION_NAME', view)}
    `)
    if (!rows.length) return []
    const columns = await this.listTableColumns(view)
    const columnList = columns.length ? ` (${columns.map((c) => this.wrapIdentifier(c.columnName)).join(', ')})` : ''
    return [`CREATE VIEW ${this.wrapIdentifier(rows[0].NAME)}${columnList} AS\n${trimmed(rows[0].SOURCE) ?? ''}`]
  }

  private async routineParamDefinitions(sql: string): Promise<any[]> {
    const { rows } = await this.driverExecuteSingle(sql)
    return rows.map((row) => ({ ...row, TYPE_NAME: firebirdTypeName(row) }))
  }

  async getRoutineCreateScript(routine: string, type: string, _schema?: string, _id?: string): Promise<string[]> {
    const isFunction = type === 'function'
    const fieldColumns = (alias: string) => `
      fld.RDB$FIELD_TYPE AS FIELD_TYPE, fld.RDB$FIELD_SUB_TYPE AS SUB_TYPE,
      fld.RDB$FIELD_LENGTH AS FIELD_LENGTH, fld.RDB$CHARACTER_LENGTH AS CHAR_LEN,
      fld.RDB$FIELD_PRECISION AS PREC, fld.RDB$FIELD_SCALE AS SCALE,
      TRIM(${alias}) AS NAME
    `
    const noPackage = (alias: string) => this.hasPackages ? `AND ${alias}.RDB$PACKAGE_NAME IS NULL` : ''

    if (!isFunction) {
      const { rows } = await this.driverExecuteSingle(`
        SELECT TRIM(p.RDB$PROCEDURE_NAME) AS NAME, p.RDB$PROCEDURE_SOURCE AS SOURCE
        FROM RDB$PROCEDURES p
        WHERE ${this.nameIs('p.RDB$PROCEDURE_NAME', routine)} ${noPackage('p')}
      `)
      if (!rows.length) return []
      const params = await this.routineParamDefinitions(`
        SELECT ${fieldColumns('pp.RDB$PARAMETER_NAME')}, pp.RDB$PARAMETER_TYPE AS PARAM_TYPE
        FROM RDB$PROCEDURE_PARAMETERS pp
        LEFT JOIN RDB$FIELDS fld ON fld.RDB$FIELD_NAME = pp.RDB$FIELD_SOURCE
        WHERE ${this.nameIs('pp.RDB$PROCEDURE_NAME', routine)} ${noPackage('pp')}
        ORDER BY pp.RDB$PARAMETER_TYPE, pp.RDB$PARAMETER_NUMBER
      `)
      const inputs = params.filter((p) => Number(p.PARAM_TYPE) === 0).map((p) => `${this.wrapIdentifier(p.NAME)} ${p.TYPE_NAME}`)
      const outputs = params.filter((p) => Number(p.PARAM_TYPE) !== 0).map((p) => `${this.wrapIdentifier(p.NAME)} ${p.TYPE_NAME}`)
      const lines = [`CREATE OR ALTER PROCEDURE ${this.wrapIdentifier(rows[0].NAME)}${inputs.length ? ` (${inputs.join(', ')})` : ''}`]
      if (outputs.length) lines.push(`RETURNS (${outputs.join(', ')})`)
      lines.push(`AS\n${trimmed(rows[0].SOURCE) ?? ''}`)
      return [lines.join('\n')]
    }

    if (!this.hasPackages) return []

    const { rows } = await this.driverExecuteSingle(`
      SELECT TRIM(f.RDB$FUNCTION_NAME) AS NAME, f.RDB$FUNCTION_SOURCE AS SOURCE,
        COALESCE(f.RDB$RETURN_ARGUMENT, 0) AS RETURN_ARG
      FROM RDB$FUNCTIONS f
      WHERE ${this.nameIs('f.RDB$FUNCTION_NAME', routine)} AND f.RDB$PACKAGE_NAME IS NULL
    `)
    if (!rows.length) return []
    const args = await this.routineParamDefinitions(`
      SELECT ${fieldColumns('a.RDB$ARGUMENT_NAME')}, a.RDB$ARGUMENT_POSITION AS POS
      FROM RDB$FUNCTION_ARGUMENTS a
      LEFT JOIN RDB$FIELDS fld ON fld.RDB$FIELD_NAME = a.RDB$FIELD_SOURCE
      WHERE ${this.nameIs('a.RDB$FUNCTION_NAME', routine)} AND a.RDB$PACKAGE_NAME IS NULL
      ORDER BY a.RDB$ARGUMENT_POSITION
    `)
    const returnArg = args.find((a) => Number(a.POS) === Number(rows[0].RETURN_ARG))
    const inputs = args.filter((a) => a !== returnArg).map((a) => `${this.wrapIdentifier(a.NAME)} ${a.TYPE_NAME}`)
    return [[
      `CREATE OR ALTER FUNCTION ${this.wrapIdentifier(rows[0].NAME)}${inputs.length ? ` (${inputs.join(', ')})` : ''}`,
      `RETURNS ${returnArg?.TYPE_NAME ?? 'VARCHAR(255)'}`,
      `AS\n${trimmed(rows[0].SOURCE) ?? ''}`,
    ].join('\n')]
  }

  // Import *********************************************************************

  protected async runWithConnection<T>(child: (c: Connection) => Promise<T>): Promise<T> {
    const connection = await this.pool.getConnection()
    try {
      return await child(connection)
    } finally {
      connection.release()
    }
  }

  async importStepZero(_table: TableOrView, options?: { connection: any }): Promise<any> {
    const connection: Connection = options?.connection ?? await this.pool.getConnection()
    return { transaction: await connection.transaction() }
  }

  async importTruncateCommand(table: TableOrView, { clientExtras }: ImportFuncOptions): Promise<any> {
    const transaction: Transaction = clientExtras.transaction
    return await transaction.query(`DELETE FROM ${this.wrapIdentifier(table.name)}`)
  }

  async importLineReadCommand(_table: TableOrView, sqlString: string | string[], { clientExtras, executeOptions }: ImportFuncOptions): Promise<any> {
    const transaction: Transaction = executeOptions?.transaction ?? clientExtras?.transaction
    const sql = _.isArray(sqlString) ? sqlString.join(';') : sqlString
    const results = []
    for (const statement of this.identifyCommands(sql)) {
      results.push(await this.driverExecuteSingle(statement.text, { connection: transaction }))
    }
    return results
  }

  async importCommitCommand(_table: TableOrView, { clientExtras }: ImportFuncOptions): Promise<any> {
    return await (clientExtras.transaction as Transaction).commit()
  }

  async importRollbackCommand(_table: TableOrView, { clientExtras }: ImportFuncOptions): Promise<any> {
    const transaction: Transaction = clientExtras?.transaction
    if (transaction && !transaction.isFinished) {
      return await transaction.rollback()
    }
  }

  // Manual transactions ********************************************************

  async reserveConnection(tabId: number): Promise<void> {
    this.throwIfHasConnection(tabId)
    const max = BksConfig.db.firebird?.maxReservedConnections
    if (max && this.reservedConnections.size >= max) {
      throw new Error(errorMessages.maxReservedConnections)
    }
    const connection = await this.pool.getConnection()
    this.pushConnection(tabId, { connection, transaction: null })
  }

  async releaseConnection(tabId: number): Promise<void> {
    const reserved = this.popConnection(tabId)
    if (!reserved) return
    try {
      if (reserved.transaction && !reserved.transaction.isFinished) {
        await reserved.transaction.rollback()
      }
    } catch (e) {
      log.warn('Unable to roll back transaction while releasing connection', e)
    } finally {
      reserved.connection.release()
    }
  }

  async startTransaction(tabId: number): Promise<void> {
    const reserved = this.peekConnection(tabId)
    if (reserved.transaction && !reserved.transaction.isFinished) {
      throw new Error('A transaction is already in progress for this tab')
    }
    reserved.transaction = await reserved.connection.transaction()
  }

  async commitTransaction(tabId: number): Promise<void> {
    const reserved = this.peekConnection(tabId)
    const transaction = reserved.transaction
    reserved.transaction = null
    await transaction?.commit()
  }

  async rollbackTransaction(tabId: number): Promise<void> {
    const reserved = this.peekConnection(tabId)
    const transaction = reserved.transaction
    reserved.transaction = null
    await transaction?.rollback()
  }

  // Fields *********************************************************************

  protected parseQueryResultColumns(qr: FirebirdResult): BksField[] {
    return qr.meta.map((m) => ({
      name: m.alias,
      bksType: isBinaryField(m) ? 'BINARY' : 'UNKNOWN',
    }))
  }

  protected parseTableColumn(column: any): BksField {
    return {
      name: column.COLUMN_NAME,
      bksType: isBinaryType(column) ? 'BINARY' : 'UNKNOWN',
    }
  }
}

export default async function (server: IDbConnectionServer, database: IDbConnectionDatabase) {
  const client = new FirebirdClient(server, database)
  await client.connect()
  return client
}
