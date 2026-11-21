// SQL Anywhere client, built on the `sqlanywhere` native driver.
import knexlib from 'knex'
import _ from 'lodash'
import rawLog from '@bksLogger'
import { IdentifyResult } from 'sql-query-identifier/lib/defines'
import { BasicDatabaseClient, ExecutionContext, QueryLogOptions } from './BasicDatabaseClient'
import {
  BksField,
  BksFieldType,
  CancelableQuery,
  DatabaseEntity,
  DatabaseFilterOptions,
  ExtendedTableColumn,
  FilterOptions,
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
import { AlterTableSpec, TableKey } from '@shared/lib/dialects/models'
import { SqlAnywhereData } from '@shared/lib/dialects/anywhere'
import { SqlAnywhereChangeBuilder } from '@shared/lib/sql/change_builder/SqlAnywhereChangeBuilder'
import { joinFilters } from '@/common/utils'
import { errors } from '@/lib/errors'
import {
  buildDeleteQueries,
  buildInsertQueries,
  buildInsertQuery,
  buildSchemaFilter,
  buildSelectQueriesFromUpdates,
  buildUpdateQueries,
  errorMessages,
} from './utils'
import { GenericBinaryTranscoder } from '../serialization/transcoders'
import { SqlAnywhereConnector } from './sqlanywhere/SqlAnywhereConnector'
import { RawStatementResult, SqlAnywhereConnection, SqlAnywherePool } from './sqlanywhere/SqlAnywhereDriver'
import { SqlAnywhereQueryCursor, SqlAnywhereTableCursor } from './sqlanywhere/SqlAnywhereCursor'

const log = rawLog.scope('sqlanywhere')
const D = SqlAnywhereData

export interface SqlAnywhereResult {
  columns: { name: string }[]
  rows: Record<string, any>[]
  arrayMode: boolean
  affectedRows: number
  /** false for statements that don't produce a result set (DML, DDL) */
  hasResultSet: boolean
}

interface ExecuteOptions {
  connection?: SqlAnywhereConnection
  /** run the text as one batch instead of a single statement */
  batch?: boolean
  params?: any[]
  [key: string]: any
}

const sqlAnywhereContext = {
  getExecutionContext(): ExecutionContext {
    return null
  },
  logQuery(_query: string, _options: QueryLogOptions, _context: ExecutionContext): Promise<number | string> {
    return null
  },
}

// Owners of catalog objects. These are hidden from the sidebar.
const SYSTEM_OWNERS = [
  'SYS', 'rs_systabgroup', 'SA_DEBUG', 'dbo_sys', 'diagnostics', 'PUBLIC',
  'SYS_SPATIAL_ADMIN_ROLE', 'SYS_RUN_REPLICATION_ROLE', 'SYS_REPLICATION_ADMIN_ROLE',
]
// Objects shipped in the dbo schema by the server itself
const DBO_SYSTEM_TABLE = /^(RowGenerator|EXCLUDEOBJECT|spt_|jdbc_|ml_|migrate_|sa_|sys)/i
const DBO_SYSTEM_ROUTINE = /^(sa_|sp_|xp_|st_|ml_|java_|rs_|jdbc_|dbo_|sys|debugger_|migrate_|_)/i

// SYS.SYSTAB.table_type values
const TABLE_TYPE_BASE = 1
const TABLE_TYPE_MATVIEW = 2
const TABLE_TYPE_GLOBAL_TEMP = 3
const TABLE_TYPE_VIEW = 21

// knex is only used to generate DML. SQL Anywhere accepts the bracket quoting
// used by the mssql dialect, but needs 0x literals for binary and 1/0 for bits.
const knex = knexlib({ client: 'mssql' })
const baseEscapeBinding = knex.client._escapeBinding
knex.client._escapeBinding = function (value: any, context: any) {
  if (Buffer.isBuffer(value)) return `0x${value.toString('hex')}`
  if (_.isBoolean(value)) return value ? '1' : '0'
  return baseEscapeBinding.call(this, value, context)
}

/** The mssql knex dialect appends a row count query to updates and deletes */
function stripRowCount(sql: string): string {
  return sql.replace(/;\s*select @@rowcount\s*$/i, '')
}

function lit(value: any): string {
  if (_.isNil(value)) return 'NULL'
  return `'${String(value).replaceAll("'", "''")}'`
}

function triggerEvents(event: string): string {
  switch (event) {
    case 'A': return 'INSERT, DELETE'
    case 'B': return 'INSERT, UPDATE'
    case 'C': return 'UPDATE'
    case 'D': return 'DELETE'
    case 'E': return 'DELETE, UPDATE'
    case 'I': return 'INSERT'
    case 'U': return 'UPDATE'
    case 'M': return 'INSERT, DELETE, UPDATE'
    default: return event
  }
}

function triggerTiming(timing: string): string {
  switch (timing) {
    case 'A': return 'AFTER'
    case 'B': return 'BEFORE'
    case 'I':
    case 'K': return 'INSTEAD OF'
    case 'R': return 'RESOLVE'
    case 'S': return 'AFTER'
    default: return timing
  }
}

function toResult(raw: RawStatementResult): SqlAnywhereResult {
  if (Array.isArray(raw)) {
    const names = raw.length ? Object.keys(raw[0]) : []
    return {
      columns: names.map((name) => ({ name })),
      rows: raw,
      arrayMode: false,
      affectedRows: 0,
      hasResultSet: true,
    }
  }
  return {
    columns: [],
    rows: [],
    arrayMode: false,
    affectedRows: typeof raw === 'number' ? raw : 0,
    hasResultSet: false,
  }
}

export class SqlAnywhereClient extends BasicDatabaseClient<SqlAnywhereResult> {
  connector: SqlAnywhereConnector
  transcoders = [GenericBinaryTranscoder]
  private _defaultSchema = D.defaultSchema || 'dbo'
  private _version = ''

  constructor(server: IDbConnectionServer, database: IDbConnectionDatabase) {
    super(knex, sqlAnywhereContext, server, database)
    this.dialect = 'mssql'
    this.readOnlyMode = server?.config?.readOnlyMode || false
    this.connector = new SqlAnywhereConnector({ server, database })
    this.createUpsertFunc = this.createUpsertSQL
  }

  // Connection ******************************************************************

  async connect(signal?: AbortSignal): Promise<void> {
    await super.connect(signal)
    try {
      const { rows } = await this.driverExecuteSingle(
        `SELECT CURRENT USER AS current_user_name, PROPERTY('ProductName') AS product, PROPERTY('ProductVersion') AS version`
      )
      const row = rows[0] || {}
      if (row.current_user_name) this._defaultSchema = row.current_user_name
      this._version = [row.product, row.version].filter((s) => !!s).join(' ')
    } catch (e) {
      log.warn('Unable to read server information', e)
    }
  }

  async disconnect(): Promise<void> {
    await super.disconnect()
  }

  private async pool(): Promise<SqlAnywherePool> {
    return await this.connector.getRawConnection()
  }

  // Metadata ********************************************************************

  async supportedFeatures(): Promise<SupportedFeatures> {
    return {
      customRoutines: true,
      comments: false,
      properties: true,
      partitions: false,
      editPartitions: false,
      backups: false,
      backDirFormat: false,
      restore: false,
      indexNullsNotDistinct: false,
      transactions: false,
      filterTypes: ['standard'],
    }
  }

  async versionString(): Promise<string> {
    return this._version
  }

  async defaultSchema(): Promise<string> {
    return this._defaultSchema
  }

  getBuilder(table: string, schema: string = this._defaultSchema) {
    return new SqlAnywhereChangeBuilder(table, schema, [])
  }

  wrapIdentifier(value: string): string {
    return D.wrapIdentifier(value)
  }

  private qualify(name: string, schema?: string) {
    return schema ? `${this.wrapIdentifier(schema)}.${this.wrapIdentifier(name)}` : this.wrapIdentifier(name)
  }

  private systemOwnerList() {
    return SYSTEM_OWNERS.map(lit).join(', ')
  }

  async listDatabases(_filter?: DatabaseFilterOptions): Promise<string[]> {
    try {
      const { rows } = await this.driverExecuteSingle(`SELECT DB_NAME(Number) AS name FROM sa_db_list() ORDER BY name`)
      const names = rows.map((r) => r.name).filter((n) => !!n)
      if (names.length) return names
    } catch (e) {
      log.warn('Unable to list databases', e)
    }
    const { rows } = await this.driverExecuteSingle(`SELECT DB_NAME() AS name`)
    return rows.map((r) => r.name)
  }

  async listSchemas(filter?: SchemaFilterOptions): Promise<string[]> {
    const schemaFilter = buildSchemaFilter(filter, 'u.user_name', (s) => this.wrapIdentifier(s))
    const sql = `
      SELECT u.user_name AS schema_name
      FROM SYS.SYSUSER u
      WHERE u.user_name NOT IN (${this.systemOwnerList()})
        AND (
          u.user_name = CURRENT USER
          OR EXISTS (SELECT 1 FROM SYS.SYSTAB t WHERE t.creator = u.user_id)
          OR EXISTS (SELECT 1 FROM SYS.SYSPROCEDURE p WHERE p.creator = u.user_id)
        )
        ${schemaFilter ? `AND ${schemaFilter}` : ''}
      ORDER BY u.user_name
    `
    const { rows } = await this.driverExecuteSingle(sql)
    return rows.map((r) => r.schema_name)
  }

  private async listTablesOfType(types: number[], entityType: 'table' | 'view' | 'materialized-view', filter?: FilterOptions): Promise<TableOrView[]> {
    const schemaFilter = buildSchemaFilter(filter, 'u.user_name', (s) => this.wrapIdentifier(s))
    const sql = `
      SELECT u.user_name AS table_schema, t.table_name AS table_name
      FROM SYS.SYSTAB t
      JOIN SYS.SYSUSER u ON u.user_id = t.creator
      WHERE t.table_type IN (${types.join(', ')})
        AND u.user_name NOT IN (${this.systemOwnerList()})
        ${schemaFilter ? `AND ${schemaFilter}` : ''}
      ORDER BY u.user_name, t.table_name
    `
    const { rows } = await this.driverExecuteSingle(sql)
    return rows
      .filter((r) => !(r.table_schema === 'dbo' && DBO_SYSTEM_TABLE.test(r.table_name)))
      .map((r) => ({ schema: r.table_schema, name: r.table_name, entityType }))
  }

  async listTables(filter?: FilterOptions): Promise<TableOrView[]> {
    return await this.listTablesOfType([TABLE_TYPE_BASE, TABLE_TYPE_GLOBAL_TEMP], 'table', filter)
  }

  async listViews(filter?: FilterOptions): Promise<TableOrView[]> {
    return await this.listTablesOfType([TABLE_TYPE_VIEW], 'view', filter)
  }

  async listMaterializedViews(filter?: FilterOptions): Promise<TableOrView[]> {
    return await this.listTablesOfType([TABLE_TYPE_MATVIEW], 'materialized-view', filter)
  }

  async listMaterializedViewColumns(table: string, schema: string = this._defaultSchema): Promise<TableColumn[]> {
    const columns = await this.listTableColumns(table, schema)
    return columns.map((c) => ({
      columnName: c.columnName,
      dataType: c.dataType,
      schemaName: c.schemaName,
      tableName: c.tableName,
    }))
  }

  async listRoutines(filter?: FilterOptions): Promise<Routine[]> {
    const schemaFilter = buildSchemaFilter(filter, 'u.user_name', (s) => this.wrapIdentifier(s))
    const sql = `
      SELECT
        p.proc_id AS proc_id,
        u.user_name AS routine_schema,
        p.proc_name AS proc_name,
        (SELECT FIRST r.base_type_str FROM SYS.SYSPROCPARM r
          WHERE r.proc_id = p.proc_id AND r.parm_type = 4 ORDER BY r.parm_id) AS return_type
      FROM SYS.SYSPROCEDURE p
      JOIN SYS.SYSUSER u ON u.user_id = p.creator
      WHERE u.user_name NOT IN (${this.systemOwnerList()})
        ${schemaFilter ? `AND ${schemaFilter}` : ''}
      ORDER BY u.user_name, p.proc_name
    `
    const paramsSql = `
      SELECT pp.proc_id AS proc_id, pp.parm_name AS parm_name, pp.base_type_str AS data_type,
        pp.width AS width, pp.parm_mode_in AS mode_in, pp.parm_mode_out AS mode_out
      FROM SYS.SYSPROCPARM pp
      JOIN SYS.SYSPROCEDURE p ON p.proc_id = pp.proc_id
      JOIN SYS.SYSUSER u ON u.user_id = p.creator
      WHERE pp.parm_type = 0
        AND u.user_name NOT IN (${this.systemOwnerList()})
        ${schemaFilter ? `AND ${schemaFilter}` : ''}
      ORDER BY pp.proc_id, pp.parm_id
    `
    const { rows } = await this.driverExecuteSingle(sql)
    const params = await this.driverExecuteSingle(paramsSql)
    const grouped = _.groupBy(params.rows, (p) => String(p.proc_id))

    return rows
      .filter((r) => !(r.routine_schema === 'dbo' && DBO_SYSTEM_ROUTINE.test(r.proc_name)))
      .map((r) => {
        const type: RoutineType = r.return_type ? 'function' : 'procedure'
        return {
          id: String(r.proc_id),
          schema: r.routine_schema,
          name: r.proc_name,
          type,
          returnType: r.return_type || null,
          entityType: 'routine' as const,
          routineParams: (grouped[String(r.proc_id)] || []).map((p) => ({
            name: p.parm_name,
            type: p.data_type,
            length: p.width || undefined,
          })),
        }
      })
  }

  async listTableColumns(table?: string, schema: string = this._defaultSchema): Promise<ExtendedTableColumn[]> {
    const clauses = [`u.user_name NOT IN (${this.systemOwnerList()})`]
    if (table) clauses.push(`t.table_name = ${lit(table)}`)
    if (schema) clauses.push(`u.user_name = ${lit(schema)}`)
    const sql = `
      SELECT
        u.user_name AS table_schema,
        t.table_name AS table_name,
        c.column_name AS column_name,
        c.column_id AS ordinal_position,
        c."default" AS column_default,
        c.nulls AS is_nullable,
        c.column_type AS column_type,
        COALESCE(c.base_type_str, d.domain_name) AS data_type
      FROM SYS.SYSTABCOL c
      JOIN SYS.SYSTAB t ON t.table_id = c.table_id
      JOIN SYS.SYSUSER u ON u.user_id = t.creator
      LEFT JOIN SYS.SYSDOMAIN d ON d.domain_id = c.domain_id
      WHERE ${clauses.join(' AND ')}
      ORDER BY u.user_name, t.table_name, c.column_id
    `
    const { rows } = await this.driverExecuteSingle(sql)
    return rows.map((row) => ({
      schemaName: row.table_schema,
      tableName: row.table_name,
      columnName: row.column_name,
      dataType: row.data_type,
      ordinalPosition: Number(row.ordinal_position),
      nullable: row.is_nullable === 'Y',
      hasDefault: !_.isNil(row.column_default),
      defaultValue: row.column_default,
      generated: row.column_type === 'C',
      bksField: this.parseTableColumn(row),
    }))
  }

  async listTableTriggers(table: string, schema: string = this._defaultSchema): Promise<TableTrigger[]> {
    const sql = `
      SELECT tr.trigger_name AS trigger_name, tr.event AS event, tr.trigger_time AS trigger_time,
        tr.trigger_defn AS trigger_defn
      FROM SYS.SYSTRIGGER tr
      JOIN SYS.SYSTAB t ON t.table_id = tr.table_id
      JOIN SYS.SYSUSER u ON u.user_id = t.creator
      WHERE tr.foreign_table_id IS NULL
        AND t.table_name = ${lit(table)}
        AND u.user_name = ${lit(schema)}
      ORDER BY tr.trigger_name
    `
    const { rows } = await this.driverExecuteSingle(sql)
    return rows.map((r) => ({
      name: r.trigger_name,
      timing: triggerTiming(r.trigger_time),
      manipulation: triggerEvents(r.event),
      action: r.trigger_defn,
      condition: null,
      table,
      schema,
    }))
  }

  async listTableIndexes(table: string, schema: string = this._defaultSchema): Promise<TableIndex[]> {
    const sql = `
      SELECT
        i.index_id AS index_id,
        i.index_name AS index_name,
        i.index_category AS index_category,
        i."unique" AS is_unique,
        ic.sequence AS seq,
        col.column_name AS column_name,
        ic."order" AS sort_order
      FROM SYS.SYSIDX i
      JOIN SYS.SYSIDXCOL ic ON ic.table_id = i.table_id AND ic.index_id = i.index_id
      JOIN SYS.SYSTABCOL col ON col.table_id = ic.table_id AND col.column_id = ic.column_id
      JOIN SYS.SYSTAB t ON t.table_id = i.table_id
      JOIN SYS.SYSUSER u ON u.user_id = t.creator
      WHERE i.index_category IN (1, 3)
        AND t.table_name = ${lit(table)}
        AND u.user_name = ${lit(schema)}
      ORDER BY i.index_id, ic.sequence
    `
    const { rows } = await this.driverExecuteSingle(sql)
    const grouped = _.groupBy(rows, (r) => String(r.index_id))
    const result = Object.keys(grouped).map((id) => {
      const blob = grouped[id]
      const first = blob[0]
      const primary = Number(first.index_category) === 1
      return {
        id,
        table,
        schema,
        name: first.index_name,
        primary,
        unique: primary || [1, 2].includes(Number(first.is_unique)),
        columns: _.sortBy(blob, (b) => Number(b.seq)).map((b) => ({
          name: b.column_name,
          order: b.sort_order === 'D' ? 'DESC' : 'ASC',
        })),
      } as TableIndex
    })
    return _.sortBy(result, (r) => Number(r.id))
  }

  async getPrimaryKeys(table: string, schema: string = this._defaultSchema): Promise<PrimaryKeyColumn[]> {
    const sql = `
      SELECT col.column_name AS column_name, ic.sequence AS seq
      FROM SYS.SYSIDX i
      JOIN SYS.SYSIDXCOL ic ON ic.table_id = i.table_id AND ic.index_id = i.index_id
      JOIN SYS.SYSTABCOL col ON col.table_id = ic.table_id AND col.column_id = ic.column_id
      JOIN SYS.SYSTAB t ON t.table_id = i.table_id
      JOIN SYS.SYSUSER u ON u.user_id = t.creator
      WHERE i.index_category = 1
        AND t.table_name = ${lit(table)}
        AND u.user_name = ${lit(schema)}
      ORDER BY ic.sequence
    `
    const { rows } = await this.driverExecuteSingle(sql)
    return rows.map((r) => ({ columnName: r.column_name, position: Number(r.seq) + 1 }))
  }

  async getPrimaryKey(table: string, schema: string = this._defaultSchema): Promise<string | null> {
    const keys = await this.getPrimaryKeys(table, schema)
    return keys.length === 1 ? keys[0].columnName : null
  }

  private foreignKeySql(where: string) {
    const action = (event: string) => `
      (SELECT FIRST CASE tr.referential_action
          WHEN 'C' THEN 'CASCADE'
          WHEN 'N' THEN 'SET NULL'
          WHEN 'D' THEN 'SET DEFAULT'
          WHEN 'R' THEN 'RESTRICT'
          ELSE NULL END
        FROM SYS.SYSTRIGGER tr
        WHERE tr.foreign_table_id = fk.foreign_table_id
          AND tr.foreign_key_id = fk.foreign_index_id
          AND tr.event = '${event}')`
    return `
      SELECT
        fi.index_name AS constraint_name,
        fu.user_name AS from_schema,
        ft.table_name AS from_table,
        fc.column_name AS from_column,
        pu.user_name AS to_schema,
        pt.table_name AS to_table,
        pc.column_name AS to_column,
        ic.sequence + 1 AS ordinal_position,
        ${action('C')} AS on_update,
        ${action('D')} AS on_delete
      FROM SYS.SYSFKEY fk
      JOIN SYS.SYSIDX fi ON fi.table_id = fk.foreign_table_id AND fi.index_id = fk.foreign_index_id
      JOIN SYS.SYSIDXCOL ic ON ic.table_id = fk.foreign_table_id AND ic.index_id = fk.foreign_index_id
      JOIN SYS.SYSTABCOL fc ON fc.table_id = fk.foreign_table_id AND fc.column_id = ic.column_id
      JOIN SYS.SYSTABCOL pc ON pc.table_id = fk.primary_table_id AND pc.column_id = ic.primary_column_id
      JOIN SYS.SYSTAB ft ON ft.table_id = fk.foreign_table_id
      JOIN SYS.SYSUSER fu ON fu.user_id = ft.creator
      JOIN SYS.SYSTAB pt ON pt.table_id = fk.primary_table_id
      JOIN SYS.SYSUSER pu ON pu.user_id = pt.creator
      WHERE ${where}
      ORDER BY fi.index_name, ic.sequence
    `
  }

  protected parseForeignKeyRow(row: any) {
    const parsed = super.parseForeignKeyRow(row)
    // SQL Anywhere's default referential action is RESTRICT
    parsed.onUpdate = parsed.onUpdate ?? 'RESTRICT'
    parsed.onDelete = parsed.onDelete ?? 'RESTRICT'
    return parsed
  }

  async getOutgoingKeys(table: string, schema: string = this._defaultSchema): Promise<TableKey[]> {
    const sql = this.foreignKeySql(`ft.table_name = ${lit(table)} AND fu.user_name = ${lit(schema)}`)
    const { rows } = await this.driverExecuteSingle(sql)
    return this.parseForeignKeys(rows)
  }

  async getIncomingKeys(table: string, schema: string = this._defaultSchema): Promise<TableKey[]> {
    const sql = this.foreignKeySql(`pt.table_name = ${lit(table)} AND pu.user_name = ${lit(schema)}`)
    const { rows } = await this.driverExecuteSingle(sql)
    return this.parseForeignKeys(rows)
  }

  async getTableReferences(table: string, schema: string = this._defaultSchema): Promise<string[]> {
    const keys = await this.getOutgoingKeys(table, schema)
    return _.uniq(keys.map((k) => k.toTable))
  }

  async getTableProperties(table: string, schema: string = this._defaultSchema): Promise<TableProperties | null> {
    const sizeSql = `
      SELECT (t.table_page_count + t.ext_page_count) * DB_PROPERTY('PageSize') AS table_size,
        (SELECT SUM(i2.leaf_page_count) FROM SYS.SYSPHYSIDX i2 WHERE i2.table_id = t.table_id) * DB_PROPERTY('PageSize') AS index_size
      FROM SYS.SYSTAB t
      JOIN SYS.SYSUSER u ON u.user_id = t.creator
      WHERE t.table_name = ${lit(table)} AND u.user_name = ${lit(schema)}
    `
    let size: number
    let indexSize: number
    try {
      const { rows } = await this.driverExecuteSingle(sizeSql)
      size = rows[0] && !_.isNil(rows[0].table_size) ? Number(rows[0].table_size) : undefined
      indexSize = rows[0] && !_.isNil(rows[0].index_size) ? Number(rows[0].index_size) : undefined
    } catch (e) {
      log.warn('Unable to read table size', e)
    }

    const [indexes, relations, triggers] = await Promise.all([
      this.listTableIndexes(table, schema),
      this.getTableKeys(table, schema),
      this.listTableTriggers(table, schema),
    ])
    return { size, indexSize, indexes, relations, triggers }
  }

  // Queries *********************************************************************

  async getQuerySelectTop(table: string, limit: number, schema: string = this._defaultSchema): Promise<string> {
    return `SELECT TOP ${limit} * FROM ${this.qualify(table, schema)}`
  }

  private buildFilterString(filters: string | TableFilter[]): string {
    if (_.isString(filters)) return filters.trim() ? `WHERE ${filters}` : ''
    if (!filters || !filters.length) return ''
    const clauses = filters.map((item) => {
      const field = this.wrapIdentifier(item.field)
      const type = item.type.toUpperCase()
      if (item.type.includes('is')) return `${field} ${type} NULL`
      const value = _.isArray(item.value)
        ? `(${item.value.map((v) => lit(v)).join(',')})`
        : lit(item.value)
      return `${field} ${type} ${value}`
    })
    return `WHERE ${joinFilters(clauses, filters)}`
  }

  private buildOrderBy(orderBy: OrderBy[]): string {
    if (!orderBy || !orderBy.length) return ''
    return 'ORDER BY ' + orderBy.map((item: any) => {
      if (_.isObject(item)) {
        return `${this.wrapIdentifier((item as OrderBy).field)} ${(item as OrderBy).dir.toUpperCase()}`
      }
      return this.wrapIdentifier(item)
    }).join(', ')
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
    const top = _.isNumber(limit)
      ? `TOP ${limit} START AT ${(_.isNumber(offset) ? offset : 0) + 1} `
      : ''
    return [
      `SELECT ${top}${columns}`,
      `FROM ${this.qualify(table, schema)}`,
      this.buildFilterString(filters),
      this.buildOrderBy(orderBy),
    ].filter((s) => !!s).join(' ')
  }

  async selectTopSql(
    table: string,
    offset: number,
    limit: number,
    orderBy: OrderBy[],
    filters: string | TableFilter[],
    schema: string = this._defaultSchema,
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
    schema: string = this._defaultSchema,
    selects: string[] = ['*']
  ): Promise<TableResult> {
    const sql = await this.selectTopSql(table, offset, limit, orderBy, filters, schema, selects)
    const result = await this.driverExecuteSingle(sql)
    let fields = this.parseQueryResultColumns(result)
    if (!fields.length) {
      // empty result sets carry no column names, fall back to the catalog
      const columns = await this.listTableColumns(table, schema)
      fields = columns.map((c) => c.bksField)
    }
    const rows = await this.serializeQueryResult(result, fields)
    return { result: rows, fields }
  }

  async getTableLength(table: string, schema: string = this._defaultSchema): Promise<number> {
    const { rows } = await this.driverExecuteSingle(`SELECT COUNT(*) AS total FROM ${this.qualify(table, schema)}`)
    return Number(rows[0]?.total ?? 0)
  }

  async selectTopStream(
    table: string,
    orderBy: OrderBy[],
    filters: string | TableFilter[],
    chunkSize: number,
    schema: string = this._defaultSchema
  ): Promise<StreamResults> {
    const columns = await this.listTableColumns(table, schema)
    const totalRows = await this.getTableLength(table, schema)
    const pool = await this.pool()
    const cursor = new SqlAnywhereTableCursor(
      pool,
      (offset, limit) => this.buildSelect(table, offset, limit, orderBy, filters, schema),
      chunkSize
    )
    return { totalRows, columns, cursor }
  }

  async queryStream(query: string, chunkSize: number): Promise<StreamResults> {
    this.readOnlyCheck(query, {})
    const pool = await this.pool()
    return { cursor: new SqlAnywhereQueryCursor(pool, query, chunkSize) }
  }

  /** Splitting is unsafe for compound statements, those run as one batch */
  private needsBatch(queryText: string, commands: IdentifyResult[]) {
    return commands.length > 1 && /\bBEGIN\b/i.test(queryText)
  }

  private toNgResult(result: SqlAnywhereResult, command?: IdentifyResult): NgQueryResult {
    const fields = result.columns.map((c, idx) => ({ id: `c${idx}`, name: c.name }))
    const names = result.columns.map((c) => c.name)
    const rows = result.rows.map((row) => {
      const out: Record<string, any> = {}
      names.forEach((name, idx) => { out[`c${idx}`] = row[name] })
      return out
    })
    return {
      command: command?.type || (result.hasResultSet ? 'SELECT' : undefined),
      rows,
      fields,
      rowCount: rows.length,
      affectedRows: result.affectedRows,
      text: command?.text,
    }
  }

  async executeQuery(queryText: string, options: ExecuteOptions = {}): Promise<NgQueryResult[]> {
    const commands = this.identifyCommands(queryText)
    const run = async (connection: SqlAnywhereConnection) => {
      const opts = { ...options, connection }
      const results: NgQueryResult[] = []
      try {
        if (!commands.length || this.needsBatch(queryText, commands)) {
          const raw = await this.driverExecuteMultiple(queryText, { ...opts, batch: true })
          results.push(...raw.map((r) => this.toNgResult(r, commands.length === 1 ? commands[0] : undefined)))
        } else {
          for (const command of commands) {
            const raw = await this.driverExecuteSingle(command.text, opts)
            results.push(this.toNgResult(raw, command))
          }
        }
        if (!options.connection) await connection.commit()
      } catch (e) {
        if (!options.connection) {
          try { await connection.rollback() } catch { /* connection may be gone */ }
        }
        throw e
      }
      return results
    }

    if (options.connection) return await run(options.connection)
    const pool = await this.pool()
    return await pool.withConnection(run)
  }

  async query(queryText: string, _tabId?: number, _options?: any): Promise<CancelableQuery> {
    let connection: SqlAnywhereConnection | null = null
    let canceled = false
    let finished = false
    const pool = await this.pool()

    const markCanceled = (err: any) => {
      if (canceled && err && typeof err === 'object') {
        err.sqlectronError = 'CANCELED_BY_USER'
      }
      return err
    }

    return {
      execute: async (): Promise<NgQueryResult[]> => {
        if (canceled) throw markCanceled(new Error(errors.CANCELED_BY_USER.message))
        connection = await pool.acquire()
        try {
          return await this.executeQuery(queryText, { connection })
            .then(async (r) => { await connection.commit(); return r })
        } catch (err) {
          try { await connection.rollback() } catch { /* connection may be gone */ }
          throw markCanceled(err)
        } finally {
          finished = true
          pool.release(connection)
        }
      },
      cancel: async (): Promise<void> => {
        if (finished) return
        canceled = true
        if (!connection) return
        if (_.isNil(connection.connectionNumber)) {
          throw new Error('Query cannot be canceled: unknown connection number')
        }
        // Dropping the connection from a second session stops the request.
        // The dropped connection is discarded when it returns to the pool.
        connection.broken = true
        const killer = await pool.openDetached()
        try {
          await killer.exec(`DROP CONNECTION ${Number(connection.connectionNumber)}`)
        } finally {
          await killer.close()
        }
      },
    }
  }

  protected async rawExecuteQuery(q: string, options: ExecuteOptions): Promise<SqlAnywhereResult | SqlAnywhereResult[]> {
    log.debug('RUNNING', q)
    const params = options.params || []
    const run = async (conn: SqlAnywhereConnection) => {
      const raw = options.batch ? await conn.execBatch(q, params) : [await conn.exec(q, params)]
      return raw.map(toResult)
    }

    let results: SqlAnywhereResult[]
    if (options.connection) {
      results = await run(options.connection)
    } else {
      const pool = await this.pool()
      results = await pool.withConnection(async (conn) => {
        try {
          const r = await run(conn)
          await conn.commit()
          return r
        } catch (e) {
          try { await conn.rollback() } catch { /* ignore */ }
          throw e
        }
      })
    }
    return options.multiple ? results : results[0]
  }

  protected async checkIsConnected(): Promise<boolean> {
    try {
      await this.rawExecuteQuery('SELECT 1 FROM DUMMY', {})
      return true
    } catch {
      return false
    }
  }

  // Edits ***********************************************************************

  private buildChangeQueries(changes: TableChanges): string[] {
    return [
      ...buildInsertQueries(this.knex, changes.inserts || []),
      ...buildUpdateQueries(this.knex, changes.updates || []).map(stripRowCount),
      ...buildDeleteQueries(this.knex, changes.deletes || []).map(stripRowCount),
    ].filter((q) => !!q && _.isString(q))
  }

  async applyChangesSql(changes: TableChanges): Promise<string> {
    await this.deserializeTableChanges(changes)
    const queries = this.buildChangeQueries(changes)
    return queries.length ? `${queries.join(';\n')};` : ''
  }

  async executeApplyChanges(changes: TableChanges): Promise<TableUpdateResult[]> {
    if (this.readOnlyMode) throw new Error(errorMessages.readOnly)
    const pool = await this.pool()
    return await pool.withConnection(async (connection) => {
      const results: TableUpdateResult[] = []
      try {
        const inserts = await Promise.all((changes.inserts || []).map(async (insert) => {
          const columns = await this.listTableColumns(insert.table, insert.schema)
          return buildInsertQuery(this.knex, insert, { columns })
        }))
        const statements = [
          ...inserts,
          ...buildUpdateQueries(this.knex, changes.updates || []).map(stripRowCount),
          ...buildDeleteQueries(this.knex, changes.deletes || []).map(stripRowCount),
        ]
        for (const sql of statements) {
          await this.driverExecuteSingle(sql, { connection })
        }
        if (changes.updates?.length) {
          for (const sql of buildSelectQueriesFromUpdates(this.knex, changes.updates)) {
            const r = await this.driverExecuteSingle(sql, { connection })
            if (r.rows[0]) results.push(r.rows[0])
          }
        }
        await connection.commit()
      } catch (e) {
        log.error('apply changes failed', e)
        try { await connection.rollback() } catch { /* ignore */ }
        throw e
      }
      return results
    })
  }

  createUpsertSQL({ schema, name }: DatabaseEntity, data: { [key: string]: any }[], _primaryKeys: string[]): string {
    // INSERT ... ON EXISTING UPDATE matches rows on the primary key
    const insert = knex(name).withSchema(schema).insert(data).toQuery()
    return insert.replace(/\)\s+values\s+\(/i, ') ON EXISTING UPDATE VALUES (')
  }

  // Structure *******************************************************************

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
    throw new Error('Creating databases is not supported for SQL Anywhere connections. Use the dbinit utility instead.')
  }

  async createDatabaseSQL(): Promise<string> {
    throw new Error('Creating databases is not supported for SQL Anywhere connections.')
  }

  async getTableCreateScript(table: string, schema: string = this._defaultSchema): Promise<string> {
    const columns = await this.listTableColumns(table, schema)
    const pks = await this.getPrimaryKeys(table, schema)
    const lines = columns.map((c) => {
      const parts = [`  ${this.wrapIdentifier(c.columnName)}`, c.dataType]
      if (c.generated) {
        parts.push(`COMPUTE (${c.defaultValue ?? ''})`)
      } else if (c.hasDefault) {
        parts.push(`DEFAULT ${c.defaultValue}`)
      }
      parts.push(c.nullable ? 'NULL' : 'NOT NULL')
      return parts.join(' ')
    })
    if (pks.length) {
      lines.push(`  PRIMARY KEY (${_.sortBy(pks, 'position').map((p) => this.wrapIdentifier(p.columnName)).join(', ')})`)
    }
    return `CREATE TABLE ${this.qualify(table, schema)} (\n${lines.join(',\n')}\n);`
  }

  async getViewCreateScript(view: string, schema: string = this._defaultSchema): Promise<string[]> {
    const sql = `
      SELECT viewtext AS definition FROM SYS.SYSVIEWS
      WHERE viewname = ${lit(view)} AND vcreator = ${lit(schema)}
    `
    const { rows } = await this.driverExecuteSingle(sql)
    return rows.map((r) => r.definition)
  }

  async getRoutineCreateScript(routine: string, _type: string, schema: string = this._defaultSchema): Promise<string[]> {
    const sql = `
      SELECT COALESCE(p.source, p.proc_defn) AS definition
      FROM SYS.SYSPROCEDURE p
      JOIN SYS.SYSUSER u ON u.user_id = p.creator
      WHERE p.proc_name = ${lit(routine)} AND u.user_name = ${lit(schema)}
    `
    const { rows } = await this.driverExecuteSingle(sql)
    return rows.map((r) => r.definition)
  }

  async alterTableSql(change: AlterTableSpec): Promise<string> {
    const { table, schema } = change
    const columns = await this.listTableColumns(table, schema || this._defaultSchema)
    const builder = new SqlAnywhereChangeBuilder(table, schema || this._defaultSchema, columns)
    return builder.alterTable(change)
  }

  async setTableDescription(table: string, description: string, schema: string = this._defaultSchema): Promise<string> {
    const sql = `COMMENT ON TABLE ${this.qualify(table, schema)} IS ${description ? lit(description) : 'NULL'}`
    await this.driverExecuteSingle(sql)
    return description
  }

  async setElementNameSql(elementName: string, newElementName: string, typeOfElement: DatabaseElement, schema: string = this._defaultSchema): Promise<string> {
    if (typeOfElement === DatabaseElement.TABLE) {
      return `ALTER TABLE ${this.qualify(elementName, schema)} RENAME ${this.wrapIdentifier(newElementName)}`
    }
    return ''
  }

  async dropElement(elementName: string, typeOfElement: DatabaseElement, schema: string = this._defaultSchema): Promise<void> {
    const target = typeOfElement === DatabaseElement.SCHEMA
      ? this.wrapIdentifier(elementName)
      : this.qualify(elementName, schema)
    await this.driverExecuteSingle(`DROP ${D.wrapLiteral(typeOfElement)} ${target}`)
  }

  async truncateElementSql(elementName: string, typeOfElement: DatabaseElement, schema: string = this._defaultSchema): Promise<string> {
    if (typeOfElement !== DatabaseElement.TABLE) return ''
    return `TRUNCATE TABLE ${this.qualify(elementName, schema)}`
  }

  async truncateAllTables(schema: string = this._defaultSchema): Promise<void> {
    const tables = await this.listTables({ schema })
    if (!tables.length) return
    const pool = await this.pool()
    await pool.withConnection(async (connection) => {
      try {
        for (const t of tables) {
          await this.driverExecuteSingle(`TRUNCATE TABLE ${this.qualify(t.name, t.schema)}`, { connection })
        }
        await connection.commit()
      } catch (e) {
        try { await connection.rollback() } catch { /* ignore */ }
        throw e
      }
    })
  }

  async duplicateTableSql(tableName: string, duplicateTableName: string, schema: string = this._defaultSchema): Promise<string> {
    return `SELECT * INTO ${this.qualify(duplicateTableName, schema)} FROM ${this.qualify(tableName, schema)}`
  }

  async duplicateTable(tableName: string, duplicateTableName: string, schema: string = this._defaultSchema): Promise<void> {
    // SELECT ... INTO is identified as a read, so check read-only mode here
    if (this.readOnlyMode) throw new Error(errorMessages.readOnly)
    const sql = await this.duplicateTableSql(tableName, duplicateTableName, schema)
    await this.driverExecuteSingle(sql)
  }

  // Fields **********************************************************************

  protected parseTableColumn(column: { column_name?: string, data_type?: string } & Record<string, any>): BksField {
    const type = (column.data_type || '').toLowerCase()
    const bksType: BksFieldType = /binary|image|varbit/.test(type) ? 'BINARY' : 'UNKNOWN'
    return { name: column.column_name, bksType }
  }

  protected parseQueryResultColumns(qr: SqlAnywhereResult): BksField[] {
    const first = qr.rows[0] || {}
    return qr.columns.map((c) => ({
      name: c.name,
      bksType: Buffer.isBuffer(first[c.name]) ? 'BINARY' : 'UNKNOWN',
    }))
  }
}

export default async function (server: IDbConnectionServer, database: IDbConnectionDatabase) {
  const client = new SqlAnywhereClient(server, database)
  await client.connect()
  return client
}
