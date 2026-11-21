import * as snowflake from 'snowflake-sdk';
import type { Connection, ConnectionOptions, DataType, RowMode, RowStatement, Binds } from 'snowflake-sdk';
import knexlib from 'knex';
import _ from 'lodash';
import { SnowflakeDialect } from '@beekeeperstudio/knex-snowflake-dialect';
import BksConfig from '@/common/bksConfig';
import rawLog from '@bksLogger';
import { joinFilters } from '@/common/utils';
import { SnowflakeData } from '@shared/lib/dialects/snowflake';
import { SnowflakeChangeBuilder } from '@shared/lib/sql/change_builder/SnowflakeChangeBuilder';
import { ForeignKeyRow, TableKey } from '@shared/lib/dialects/models';
import { IdentifyResult } from 'sql-query-identifier/lib/defines';
import {
  BksField,
  BksFieldType,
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
} from '../models';
import { DatabaseElement, IDbConnectionDatabase, SnowflakeAuthType } from '../types';
import { IDbConnectionServer } from '../backendTypes';
import { GenericBinaryTranscoder } from '../serialization/transcoders';
import { BasicDatabaseClient, ExecutionContext, QueryLogOptions } from './BasicDatabaseClient';
import {
  buildDeleteQueries,
  buildInsertQuery,
  buildSchemaFilter,
  buildSelectQueriesFromUpdates,
  buildUpdateQueries,
  errorMessages,
} from './utils';
import { SnowflakeCursor } from './snowflake/SnowflakeCursor';
import {
  argumentTypesSignature,
  formatColumnType,
  normalizeAccount,
  normalizeArrayRow,
  normalizeObjectRow,
  numberColumnIndexes,
  parseArgumentSignature,
  parseShowColumnList,
  quoteSnowflakeString,
  startStatement,
} from './snowflake/utils';

const log = rawLog.scope('snowflake');

const D = SnowflakeData;

/** Values fetched as strings to keep precision and the server's formatting. */
const FETCH_AS_STRING: DataType[] = ['Number', 'Date'];

const APPLICATION_NAME = 'JazzyStudio';

const snowflakeContext = {
  getExecutionContext(): ExecutionContext {
    return null;
  },
  logQuery(_query: string, _options: QueryLogOptions, _context: ExecutionContext): Promise<number | string> {
    return null;
  },
};

interface SnowflakeColumn {
  name: string
  type: string
  binary: boolean
}

export interface SnowflakeResult {
  statement: RowStatement | null
  rows: any[]
  columns: SnowflakeColumn[]
  arrayMode: boolean
  rowsAffected: number | undefined
}

interface SnowflakeExecuteOptions {
  connection?: Connection
  rowMode?: RowMode
  binds?: Binds
  fetchAsString?: DataType[]
  multiple?: boolean
  statements?: IdentifyResult[]
  tabId?: number
  overrideReadonly?: boolean
  [key: string]: any
}

let sdkConfigured = false;

function configureSdk() {
  if (sdkConfigured) return;
  sdkConfigured = true;
  try {
    snowflake.configure({ logLevel: 'ERROR' });
  } catch (e) {
    log.warn('Unable to configure snowflake-sdk logging', e);
  }
}

function createKnex() {
  const knex = knexlib({
    client: SnowflakeDialect as any,
    // keep identifiers exactly as the catalog reports them (the dialect
    // upper-cases unquoted names by default)
    wrapIdentifier: (value: string, origImpl: (v: string) => string) => origImpl(value),
  } as any);
  const escapeBinding = knex.client._escapeBinding;
  knex.client._escapeBinding = function (value: any, context: any) {
    if (typeof value === 'string') {
      return quoteSnowflakeString(value);
    }
    if (Buffer.isBuffer(value)) {
      return `X'${value.toString('hex')}'`;
    }
    return escapeBinding.call(this, value, context);
  };
  return knex;
}

export class SnowflakeClient extends BasicDatabaseClient<SnowflakeResult, Connection> {
  server: IDbConnectionServer;
  database: IDbConnectionDatabase;
  transcoders = [GenericBinaryTranscoder];

  private mainConnection: Connection | null = null;
  private connectingMain: Promise<Connection> | null = null;
  private writeSession: Connection | null = null;
  private writeQueue: Promise<any> = Promise.resolve();
  private writeIdleTimer: NodeJS.Timeout | null = null;
  private passcodeUsed = false;
  private _defaultSchema = 'PUBLIC';
  private _version: string | null = null;

  constructor(server: IDbConnectionServer, database: IDbConnectionDatabase) {
    super(createKnex(), snowflakeContext, server, database);
    this.dialect = 'snowflake';
    this.readOnlyMode = server?.config?.readOnlyMode || false;
    this.createUpsertFunc = this.createUpsertSQL.bind(this);
  }

  // Connection *****************************************************************

  private buildConnectionOptions(primary: boolean): ConnectionOptions {
    const config = this.server.config;
    const options = config.snowflakeOptions || {};
    const authType = options.authType ?? SnowflakeAuthType.Default;
    const snowflakeConfig = BksConfig.db?.snowflake;

    const connOptions: ConnectionOptions = {
      account: normalizeAccount(options.accountId),
      username: config.user || undefined,
      database: this.db || undefined,
      warehouse: options.defaultWarehouse || undefined,
      application: APPLICATION_NAME,
      clientSessionKeepAlive: true,
      fetchAsString: FETCH_AS_STRING,
    };

    if (snowflakeConfig?.connectionTimeout) {
      connOptions.timeout = Number(snowflakeConfig.connectionTimeout);
    }

    switch (authType) {
      case SnowflakeAuthType.Browser:
        connOptions.authenticator = 'EXTERNALBROWSER';
        // reuse the SSO token for the extra sessions used by transactions
        connOptions.clientStoreTemporaryCredential = true;
        break;
      case SnowflakeAuthType.MFACode:
        connOptions.authenticator = 'USERNAME_PASSWORD_MFA';
        connOptions.password = config.password || undefined;
        connOptions.clientRequestMFAToken = true;
        // a passcode can only be used once, later sessions rely on the MFA token cache
        if (primary || !this.passcodeUsed) {
          connOptions.passcode = options.passcode || undefined;
        }
        break;
      case SnowflakeAuthType.MFANotif:
        connOptions.authenticator = 'USERNAME_PASSWORD_MFA';
        connOptions.password = config.password || undefined;
        connOptions.clientRequestMFAToken = true;
        break;
      default:
        connOptions.authenticator = 'SNOWFLAKE';
        connOptions.password = config.password || undefined;
    }

    return connOptions;
  }

  /** Opens a new Snowflake session with the connection's settings. */
  private async openSession(primary = false): Promise<Connection> {
    configureSdk();
    const options = this.buildConnectionOptions(primary);
    const connection = snowflake.createConnection(options);
    if (options.authenticator === 'EXTERNALBROWSER') {
      await connection.connectAsync();
    } else {
      await new Promise<void>((resolve, reject) => {
        connection.connect((err) => err ? reject(err) : resolve());
      });
    }
    if (options.passcode) this.passcodeUsed = true;
    return connection;
  }

  private async closeSession(connection: Connection | null) {
    if (!connection) return;
    try {
      await new Promise<void>((resolve) => {
        connection.destroy(() => resolve());
      });
    } catch (e) {
      log.warn('Error closing snowflake session', e);
    }
  }

  private async getMainConnection(): Promise<Connection> {
    if (this.mainConnection && this.mainConnection.isUp()) {
      return this.mainConnection;
    }
    if (!this.connectingMain) {
      this.connectingMain = (async () => {
        try {
          if (this.mainConnection) {
            log.info('Snowflake session is no longer up, reconnecting');
            await this.closeSession(this.mainConnection);
          }
          this.mainConnection = await this.openSession(true);
          return this.mainConnection;
        } finally {
          this.connectingMain = null;
        }
      })();
    }
    return await this.connectingMain;
  }

  async connect(signal?: AbortSignal): Promise<void> {
    await super.connect(signal);

    if (!this.server.config.snowflakeOptions?.accountId) {
      throw new Error('Snowflake connections require an account identifier');
    }

    this.mainConnection = await this.openSession(true);

    const result = await this.driverExecuteSingle(
      'SELECT CURRENT_VERSION() AS "version", CURRENT_DATABASE() AS "database", CURRENT_SCHEMA() AS "schema"',
      { overrideReadonly: true }
    );
    const row = result.rows[0] || {};
    this._version = row.version ?? null;
    if (!this.db && row.database) {
      this.db = row.database;
    }
    if (row.schema) {
      this._defaultSchema = row.schema;
    }
  }

  async disconnect(): Promise<void> {
    if (this.writeIdleTimer) {
      clearTimeout(this.writeIdleTimer);
      this.writeIdleTimer = null;
    }
    const reserved = Array.from(this.reservedConnections.values());
    this.reservedConnections.clear();
    await Promise.all(reserved.map((c) => this.closeSession(c)));
    await this.closeSession(this.writeSession);
    this.writeSession = null;
    await this.closeSession(this.mainConnection);
    this.mainConnection = null;
    await super.disconnect();
  }

  /**
   * Runs `fn` on a dedicated session (so transactions don't mix with
   * concurrent queries on the main session). Calls are serialized.
   */
  private async withWriteSession<T>(fn: (connection: Connection) => Promise<T>): Promise<T> {
    const run = async () => {
      if (this.writeIdleTimer) {
        clearTimeout(this.writeIdleTimer);
        this.writeIdleTimer = null;
      }
      if (!this.writeSession || !this.writeSession.isUp()) {
        await this.closeSession(this.writeSession);
        this.writeSession = await this.openSession();
      }
      try {
        return await fn(this.writeSession);
      } finally {
        this.scheduleWriteSessionClose();
      }
    };
    const result = this.writeQueue.then(run, run);
    this.writeQueue = result.catch(() => null);
    return await result;
  }

  private scheduleWriteSessionClose() {
    const idle = Number(BksConfig.db?.snowflake?.idleTimeout) || 60000;
    this.writeIdleTimer = setTimeout(() => {
      const session = this.writeSession;
      this.writeSession = null;
      this.writeIdleTimer = null;
      this.closeSession(session);
    }, idle);
    this.writeIdleTimer.unref?.();
  }

  // Metadata *******************************************************************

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
      filterTypes: ['standard', 'ilike'],
    };
  }

  async versionString(): Promise<string> {
    return this._version ? `Snowflake ${this._version}` : 'Snowflake';
  }

  async defaultSchema(): Promise<string | null> {
    return this._defaultSchema;
  }

  getBuilder(table: string, schema: string = this._defaultSchema) {
    return new SnowflakeChangeBuilder(table, schema);
  }

  wrapIdentifier(value: string): string {
    return D.wrapIdentifier(value);
  }

  private get infoSchema(): string {
    return `${this.wrapIdentifier(this.db)}.INFORMATION_SCHEMA`;
  }

  private qualified(name: string, schema?: string, database: string = this.db): string {
    return [database, schema, name]
      .filter((p) => !_.isNil(p) && p !== '')
      .map((p) => this.wrapIdentifier(p))
      .join('.');
  }

  private async catalogRows(sql: string): Promise<Record<string, any>[]> {
    const { rows } = await this.driverExecuteSingle(sql, { overrideReadonly: true, rowMode: 'object' });
    return rows as Record<string, any>[];
  }

  // Listing ********************************************************************

  async listDatabases(filter?: DatabaseFilterOptions): Promise<string[]> {
    const rows = await this.catalogRows('SHOW TERSE DATABASES');
    let names: string[] = rows.map((r) => r.name);
    if (filter?.only?.length) names = names.filter((n) => filter.only.includes(n));
    if (filter?.ignore?.length) names = names.filter((n) => !filter.ignore.includes(n));
    if (filter?.database) names = names.filter((n) => n === filter.database);
    return _.sortBy(names);
  }

  async listSchemas(filter?: SchemaFilterOptions): Promise<string[]> {
    if (!this.db) return [];
    const schemaFilter = buildSchemaFilter(filter, 'SCHEMA_NAME');
    const sql = `
      SELECT SCHEMA_NAME
      FROM ${this.infoSchema}.SCHEMATA
      ${schemaFilter ? `WHERE ${schemaFilter}` : ''}
      ORDER BY SCHEMA_NAME
    `;
    const rows = await this.catalogRows(sql);
    return rows.map((r) => r.SCHEMA_NAME);
  }

  private async listTableLike(filter: FilterOptions | undefined, typeClause: string, entityType: TableOrView['entityType']): Promise<TableOrView[]> {
    if (!this.db) return [];
    const schemaFilter = buildSchemaFilter(filter, 'TABLE_SCHEMA');
    const sql = `
      SELECT TABLE_SCHEMA, TABLE_NAME
      FROM ${this.infoSchema}.TABLES
      WHERE ${typeClause}
        AND TABLE_SCHEMA <> 'INFORMATION_SCHEMA'
        ${schemaFilter ? `AND ${schemaFilter}` : ''}
      ORDER BY TABLE_SCHEMA, TABLE_NAME
    `;
    const rows = await this.catalogRows(sql);
    return rows.map((r) => ({
      schema: r.TABLE_SCHEMA,
      name: r.TABLE_NAME,
      entityType,
    }));
  }

  async listTables(filter?: FilterOptions): Promise<TableOrView[]> {
    return await this.listTableLike(filter, `TABLE_TYPE NOT IN ('VIEW', 'MATERIALIZED VIEW')`, 'table');
  }

  async listViews(filter?: FilterOptions): Promise<TableOrView[]> {
    return await this.listTableLike(filter, `TABLE_TYPE = 'VIEW'`, 'view');
  }

  async listMaterializedViews(filter?: FilterOptions): Promise<TableOrView[]> {
    return await this.listTableLike(filter, `TABLE_TYPE = 'MATERIALIZED VIEW'`, 'materialized-view');
  }

  async listRoutines(filter?: FilterOptions): Promise<Routine[]> {
    if (!this.db) return [];
    const functionFilter = buildSchemaFilter(filter, 'FUNCTION_SCHEMA');
    const procedureFilter = buildSchemaFilter(filter, 'PROCEDURE_SCHEMA');

    const functions = await this.catalogRows(`
      SELECT FUNCTION_SCHEMA AS "schema", FUNCTION_NAME AS "name",
        ARGUMENT_SIGNATURE AS "signature", DATA_TYPE AS "returnType"
      FROM ${this.infoSchema}.FUNCTIONS
      WHERE FUNCTION_SCHEMA <> 'INFORMATION_SCHEMA'
      ${functionFilter ? `AND ${functionFilter}` : ''}
      ORDER BY FUNCTION_SCHEMA, FUNCTION_NAME
    `);
    const procedures = await this.catalogRows(`
      SELECT PROCEDURE_SCHEMA AS "schema", PROCEDURE_NAME AS "name",
        ARGUMENT_SIGNATURE AS "signature", DATA_TYPE AS "returnType"
      FROM ${this.infoSchema}.PROCEDURES
      WHERE PROCEDURE_SCHEMA <> 'INFORMATION_SCHEMA'
      ${procedureFilter ? `AND ${procedureFilter}` : ''}
      ORDER BY PROCEDURE_SCHEMA, PROCEDURE_NAME
    `);

    const toRoutine = (row: Record<string, any>, type: 'function' | 'procedure'): Routine => {
      const typesSignature = argumentTypesSignature(row.signature);
      return {
        id: `${type}:${row.schema}.${row.name}${typesSignature}`,
        // passed back to getRoutineCreateScript to address overloads
        oid: typesSignature,
        schema: row.schema,
        name: row.name,
        type,
        returnType: row.returnType,
        entityType: 'routine',
        routineParams: parseArgumentSignature(row.signature).map((p) => ({ name: p.name, type: p.type })),
      };
    };

    return [
      ...functions.map((r) => toRoutine(r, 'function')),
      ...procedures.map((r) => toRoutine(r, 'procedure')),
    ];
  }

  async listTableColumns(table?: string, schema?: string): Promise<ExtendedTableColumn[]> {
    if (!this.db) return [];
    const clauses = [`TABLE_SCHEMA <> 'INFORMATION_SCHEMA'`];
    if (table) clauses.push(`TABLE_NAME = ${quoteSnowflakeString(table)}`);
    if (table && !schema) schema = this._defaultSchema;
    if (schema) clauses.push(`TABLE_SCHEMA = ${quoteSnowflakeString(schema)}`);
    const sql = `
      SELECT TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, ORDINAL_POSITION, COLUMN_DEFAULT,
        IS_NULLABLE, DATA_TYPE, CHARACTER_MAXIMUM_LENGTH, NUMERIC_PRECISION, NUMERIC_SCALE,
        IS_IDENTITY, COMMENT
      FROM ${this.infoSchema}.COLUMNS
      WHERE ${clauses.join(' AND ')}
      ORDER BY TABLE_SCHEMA, TABLE_NAME, ORDINAL_POSITION
    `;
    const rows = await this.catalogRows(sql);
    return rows.map((row) => ({
      schemaName: row.TABLE_SCHEMA,
      tableName: row.TABLE_NAME,
      columnName: row.COLUMN_NAME,
      dataType: formatColumnType(row),
      ordinalPosition: Number(row.ORDINAL_POSITION),
      nullable: row.IS_NULLABLE === 'YES',
      defaultValue: row.COLUMN_DEFAULT,
      hasDefault: !_.isNil(row.COLUMN_DEFAULT) || row.IS_IDENTITY === 'YES',
      generated: false,
      comment: row.COMMENT ?? null,
      bksField: this.parseTableColumn(row),
    }));
  }

  async listMaterializedViewColumns(table: string, schema?: string): Promise<TableColumn[]> {
    const columns = await this.listTableColumns(table, schema);
    return columns.map((c) => ({
      columnName: c.columnName,
      dataType: c.dataType,
      schemaName: c.schemaName,
      tableName: c.tableName,
    }));
  }

  async listTableTriggers(_table: string, _schema?: string): Promise<TableTrigger[]> {
    // Snowflake has no triggers
    return [];
  }

  async listTableIndexes(table: string, schema: string = this._defaultSchema): Promise<TableIndex[]> {
    // Only hybrid tables have indexes. Standard tables make SHOW INDEXES fail
    // or return nothing.
    let rows: Record<string, any>[] = [];
    try {
      rows = await this.catalogRows(`SHOW INDEXES IN TABLE ${this.qualified(table, schema)}`);
    } catch (e) {
      log.debug('SHOW INDEXES failed, treating the table as having no indexes', e?.message);
      return [];
    }
    return rows.map((row, idx) => ({
      id: String(idx),
      table,
      schema,
      name: row.name,
      unique: row.is_unique === 'Y' || row.is_unique === true,
      primary: /primary/i.test(row.name ?? ''),
      columns: parseShowColumnList(row.columns).map((name) => ({ name, order: 'ASC' as const })),
    }));
  }

  async getPrimaryKeys(table: string, schema: string = this._defaultSchema): Promise<PrimaryKeyColumn[]> {
    const rows = await this.catalogRows(`SHOW PRIMARY KEYS IN TABLE ${this.qualified(table, schema)}`);
    return _.sortBy(rows, (r) => Number(r.key_sequence)).map((r) => ({
      columnName: r.column_name,
      position: Number(r.key_sequence),
    }));
  }

  async getPrimaryKey(table: string, schema?: string): Promise<string | null> {
    const keys = await this.getPrimaryKeys(table, schema);
    return keys.length === 1 ? keys[0].columnName : null;
  }

  protected parseForeignKeyRow(row: any): ForeignKeyRow {
    return {
      constraintName: row.fk_name ?? undefined,
      fromSchema: row.fk_schema_name ?? '',
      fromTable: row.fk_table_name,
      fromColumn: row.fk_column_name,
      toSchema: row.pk_schema_name ?? '',
      toTable: row.pk_table_name,
      toColumn: row.pk_column_name,
      ordinalPosition: _.isNil(row.key_sequence) ? undefined : Number(row.key_sequence),
      onUpdate: row.update_rule ?? undefined,
      onDelete: row.delete_rule ?? undefined,
    };
  }

  async getOutgoingKeys(table: string, schema: string = this._defaultSchema): Promise<TableKey[]> {
    const rows = await this.catalogRows(`SHOW IMPORTED KEYS IN TABLE ${this.qualified(table, schema)}`);
    return this.parseForeignKeys(rows);
  }

  async getIncomingKeys(table: string, schema: string = this._defaultSchema): Promise<TableKey[]> {
    const rows = await this.catalogRows(`SHOW EXPORTED KEYS IN TABLE ${this.qualified(table, schema)}`);
    return this.parseForeignKeys(rows);
  }

  async getTableReferences(table: string, schema: string = this._defaultSchema): Promise<string[]> {
    const rows = await this.catalogRows(`SHOW IMPORTED KEYS IN TABLE ${this.qualified(table, schema)}`);
    return _.uniq(rows.map((r) => r.pk_table_name));
  }

  async getTableProperties(table: string, schema: string = this._defaultSchema): Promise<TableProperties | null> {
    const rows = await this.catalogRows(`
      SELECT COMMENT, BYTES, TABLE_OWNER, CREATED, TABLE_TYPE
      FROM ${this.infoSchema}.TABLES
      WHERE TABLE_SCHEMA = ${quoteSnowflakeString(schema)} AND TABLE_NAME = ${quoteSnowflakeString(table)}
    `);
    const row = rows[0];
    if (!row) return null;
    const isView = ['VIEW', 'MATERIALIZED VIEW'].includes(row.TABLE_TYPE);
    const [indexes, relations] = isView
      ? [[], []]
      : await Promise.all([this.listTableIndexes(table, schema), this.getTableKeys(table, schema)]);
    return {
      description: row.COMMENT ?? undefined,
      size: _.isNil(row.BYTES) ? undefined : Number(row.BYTES),
      owner: row.TABLE_OWNER ?? undefined,
      createdAt: row.CREATED ? String(row.CREATED) : undefined,
      indexes,
      relations,
      triggers: [],
    };
  }

  // Create structure ***********************************************************

  async listCharsets(): Promise<string[]> {
    return [];
  }

  async getDefaultCharset(): Promise<string> {
    return null;
  }

  async listCollations(_charset: string): Promise<string[]> {
    return [];
  }

  async createDatabase(databaseName: string, _charset: string, _collation: string): Promise<string> {
    await this.driverExecuteSingle(`CREATE DATABASE ${this.wrapIdentifier(databaseName)}`);
    return databaseName;
  }

  async createDatabaseSQL(): Promise<string> {
    return 'CREATE DATABASE new_database';
  }

  private async getDdl(objectType: string, objectName: string): Promise<string | null> {
    const sql = `SELECT GET_DDL(${quoteSnowflakeString(objectType)}, ${quoteSnowflakeString(objectName)}) AS "ddl"`;
    const rows = await this.catalogRows(sql);
    return rows[0]?.ddl ?? null;
  }

  async getTableCreateScript(table: string, schema: string = this._defaultSchema): Promise<string> {
    return await this.getDdl('TABLE', this.qualified(table, schema));
  }

  async getViewCreateScript(view: string, schema: string = this._defaultSchema): Promise<string[]> {
    const ddl = await this.getDdl('VIEW', this.qualified(view, schema));
    return ddl ? [ddl] : [];
  }

  async getMaterializedViewCreateScript(view: string, schema: string = this._defaultSchema): Promise<string[]> {
    const ddl = await this.getDdl('VIEW', this.qualified(view, schema));
    return ddl ? [ddl] : [];
  }

  async getRoutineCreateScript(routine: string, type: string, schema: string = this._defaultSchema, id?: string): Promise<string[]> {
    const objectType = type === 'procedure' ? 'PROCEDURE' : 'FUNCTION';
    const signature = id && id.startsWith('(') ? id : null;
    if (!signature) {
      const view = objectType === 'PROCEDURE' ? 'PROCEDURES' : 'FUNCTIONS';
      const prefix = objectType === 'PROCEDURE' ? 'PROCEDURE' : 'FUNCTION';
      const rows = await this.catalogRows(`
        SELECT ARGUMENT_SIGNATURE AS "signature"
        FROM ${this.infoSchema}.${view}
        WHERE ${prefix}_SCHEMA = ${quoteSnowflakeString(schema)} AND ${prefix}_NAME = ${quoteSnowflakeString(routine)}
      `);
      if (!rows.length) return [];
      const scripts = await Promise.all(rows.map((r) =>
        this.getDdl(objectType, `${this.qualified(routine, schema)}${argumentTypesSignature(r.signature)}`)
      ));
      return scripts.filter((s) => !!s);
    }
    const ddl = await this.getDdl(objectType, `${this.qualified(routine, schema)}${signature}`);
    return ddl ? [ddl] : [];
  }

  // Changes ********************************************************************

  async setTableDescription(table: string, description: string, schema: string = this._defaultSchema): Promise<string> {
    const sql = `COMMENT ON TABLE ${this.qualified(table, schema)} IS ${quoteSnowflakeString(description ?? '')}`;
    await this.driverExecuteSingle(sql);
    const props = await this.getTableProperties(table, schema);
    return props?.description;
  }

  private elementKeyword(typeOfElement: DatabaseElement): string {
    switch (typeOfElement) {
      case DatabaseElement.TABLE: return 'TABLE';
      case DatabaseElement.VIEW: return 'VIEW';
      case DatabaseElement['MATERIALIZED-VIEW']: return 'MATERIALIZED VIEW';
      case DatabaseElement.SCHEMA: return 'SCHEMA';
      case DatabaseElement.DATABASE: return 'DATABASE';
      default: return null;
    }
  }

  private elementName(elementName: string, typeOfElement: DatabaseElement, schema: string): string {
    if (typeOfElement === DatabaseElement.DATABASE) return this.wrapIdentifier(elementName);
    if (typeOfElement === DatabaseElement.SCHEMA) return this.qualified(elementName);
    return this.qualified(elementName, schema);
  }

  async setElementNameSql(elementName: string, newElementName: string, typeOfElement: DatabaseElement, schema: string = this._defaultSchema): Promise<string> {
    const keyword = this.elementKeyword(typeOfElement);
    if (!keyword) return '';
    const from = this.elementName(elementName, typeOfElement, schema);
    const to = this.elementName(newElementName, typeOfElement, schema);
    return `ALTER ${keyword} ${from} RENAME TO ${to}`;
  }

  async dropElement(elementName: string, typeOfElement: DatabaseElement, schema: string = this._defaultSchema): Promise<void> {
    const keyword = this.elementKeyword(typeOfElement);
    if (!keyword) throw new Error(`Cannot drop element of type ${typeOfElement}`);
    await this.driverExecuteSingle(`DROP ${keyword} ${this.elementName(elementName, typeOfElement, schema)}`);
  }

  async truncateElementSql(elementName: string, typeOfElement: DatabaseElement, schema: string = this._defaultSchema): Promise<string> {
    if (typeOfElement !== DatabaseElement.TABLE) return '';
    return `TRUNCATE TABLE ${this.qualified(elementName, schema)}`;
  }

  async truncateAllTables(schema: string = this._defaultSchema): Promise<void> {
    const tables = await this.listTables({ schema });
    for (const table of tables) {
      await this.driverExecuteSingle(`TRUNCATE TABLE ${this.qualified(table.name, schema)}`);
    }
  }

  async duplicateTableSql(tableName: string, duplicateTableName: string, schema: string = this._defaultSchema): Promise<string> {
    return `CREATE TABLE ${this.qualified(duplicateTableName, schema)} CLONE ${this.qualified(tableName, schema)}`;
  }

  async duplicateTable(tableName: string, duplicateTableName: string, schema: string = this._defaultSchema): Promise<void> {
    if (this.readOnlyMode) throw new Error(errorMessages.readOnly);
    await this.driverExecuteSingle(await this.duplicateTableSql(tableName, duplicateTableName, schema));
  }

  createUpsertSQL({ schema, name }: DatabaseEntity, data: { [key: string]: any }[], primaryKeys: string[]): string {
    const columns = Object.keys(data[0]);
    const literal = (value: any) => this.knex.raw('?', [value ?? null]).toQuery();
    const source = data.map((row) =>
      `SELECT ${columns.map((c) => `${literal(row[c])} AS ${this.wrapIdentifier(c)}`).join(', ')}`
    ).join(' UNION ALL ');
    const on = primaryKeys.map((pk) => `target.${this.wrapIdentifier(pk)} = source.${this.wrapIdentifier(pk)}`).join(' AND ');
    const updatable = columns.filter((c) => !primaryKeys.includes(c));
    const updateClause = updatable.length
      ? `WHEN MATCHED THEN UPDATE SET ${updatable.map((c) => `target.${this.wrapIdentifier(c)} = source.${this.wrapIdentifier(c)}`).join(', ')}`
      : '';
    return `
      MERGE INTO ${this.qualified(name, schema)} AS target
      USING (${source}) AS source
      ON ${on}
      ${updateClause}
      WHEN NOT MATCHED THEN INSERT (${columns.map((c) => this.wrapIdentifier(c)).join(', ')})
      VALUES (${columns.map((c) => `source.${this.wrapIdentifier(c)}`).join(', ')})
    `;
  }

  async executeApplyChanges(changes: TableChanges, tabId?: number): Promise<TableUpdateResult[]> {
    const statements: string[] = [];

    if (changes.inserts?.length) {
      for (const insert of changes.inserts) {
        const columns = await this.listTableColumns(insert.table, insert.schema);
        statements.push(buildInsertQuery(this.knex, insert, { columns }));
      }
    }
    if (changes.updates?.length) {
      statements.push(...buildUpdateQueries(this.knex, changes.updates));
    }
    if (changes.deletes?.length) {
      statements.push(...buildDeleteQueries(this.knex, changes.deletes));
    }

    const selects = changes.updates?.length ? buildSelectQueriesFromUpdates(this.knex, changes.updates) : [];

    const run = async (connection: Connection, manageTransaction: boolean) => {
      const results: TableUpdateResult[] = [];
      if (manageTransaction) await this.runOn(connection, 'BEGIN');
      try {
        for (const sql of statements) {
          await this.driverExecuteSingle(sql, { connection });
        }
        if (manageTransaction) await this.runOn(connection, 'COMMIT');
      } catch (ex) {
        if (manageTransaction) {
          try {
            await this.runOn(connection, 'ROLLBACK');
          } catch (rollbackError) {
            log.warn('Rollback failed', rollbackError);
          }
        }
        throw ex;
      }
      for (const sql of selects) {
        const result = await this.driverExecuteSingle(sql, { connection, rowMode: 'object' });
        if (result.rows[0]) results.push(result.rows[0]);
      }
      return results;
    };

    if (!_.isNil(tabId) && this.reservedConnections.has(tabId)) {
      return await run(this.peekConnection(tabId), false);
    }
    return await this.withWriteSession((connection) => run(connection, true));
  }

  // Querying *******************************************************************

  private async runOn(connection: Connection, sql: string) {
    const { done } = startStatement(connection, { sqlText: sql });
    return await done;
  }

  protected async rawExecuteQuery(q: string, options: SnowflakeExecuteOptions = {}): Promise<SnowflakeResult | SnowflakeResult[]> {
    const connection = options.connection ?? await this.getMainConnection();
    const statements = options.statements?.length ? options.statements : this.identifyCommands(q);
    const texts = statements?.length > 1 ? statements.map((s) => s.text) : [q];

    const results: SnowflakeResult[] = [];
    for (const text of texts) {
      if (!text || !text.trim()) continue;
      log.debug('executing', text);
      const execution = startStatement(connection, {
        sqlText: text,
        binds: options.binds,
        rowMode: options.rowMode ?? 'object',
        fetchAsString: options.fetchAsString ?? FETCH_AS_STRING,
      });
      options.onStatement?.(execution.statement);
      const { statement, rows } = await execution.done;
      results.push(this.buildResult(statement, rows, (options.rowMode ?? 'object') !== 'object'));
    }

    if (options.multiple) return results;
    return results[results.length - 1] ?? { statement: null, rows: [], columns: [], arrayMode: false, rowsAffected: 0 };
  }

  private buildResult(statement: RowStatement, rows: any[], arrayMode: boolean): SnowflakeResult {
    const sfColumns = statement.getColumns() || [];
    const columns = sfColumns.map((c) => ({ name: c.getName(), type: c.getType(), binary: c.isBinary() }));
    const numberIndexes = numberColumnIndexes(sfColumns);
    if (arrayMode) {
      rows.forEach((row) => normalizeArrayRow(row, numberIndexes));
    } else {
      const numberNames = numberIndexes.map((i) => columns[i].name);
      rows.forEach((row) => normalizeObjectRow(row, numberNames));
    }
    let rowsAffected: number | undefined;
    try {
      rowsAffected = statement.getNumUpdatedRows();
    } catch {
      rowsAffected = undefined;
    }
    return { statement, rows, columns, arrayMode, rowsAffected };
  }

  private toNgResult(result: SnowflakeResult, command: IdentifyResult | undefined): NgQueryResult {
    const fields = result.columns.map((c, idx) => ({ id: `c${idx}`, name: c.name, dataType: c.type }));
    const rows = result.arrayMode
      ? result.rows.map((row: any[]) => _.zipObject(fields.map((f) => f.id), row))
      : result.rows;
    return {
      command: command?.type || 'SELECT',
      rows,
      fields,
      rowCount: rows.length,
      affectedRows: result.rowsAffected ?? 0,
      text: command?.text,
    };
  }

  async executeQuery(queryText: string, options: SnowflakeExecuteOptions = {}): Promise<NgQueryResult[]> {
    const commands = this.identifyCommands(queryText);
    const results: NgQueryResult[] = [];
    const items = commands.length ? commands : [{ text: queryText } as IdentifyResult];

    for (const command of items) {
      if (options.isCanceled?.()) break;

      if (command.executionType === 'TRANSACTION' && !_.isNil(options.tabId) && this.reservedConnections.has(options.tabId)) {
        switch (command.type) {
          case 'BEGIN_TRANSACTION':
            await this.startTransaction(options.tabId);
            continue;
          case 'COMMIT':
            await this.commitTransaction(options.tabId);
            continue;
          case 'ROLLBACK':
            await this.rollbackTransaction(options.tabId);
            continue;
        }
      }

      const result = await this.driverExecuteSingle(command.text, {
        ...options,
        rowMode: 'array',
        statements: [command],
      });
      results.push(this.toNgResult(result, command));
    }

    return results;
  }

  async query(queryText: string, tabId?: number, _options?: any): Promise<CancelableQuery> {
    const hasReserved = !_.isNil(tabId) && this.reservedConnections.has(tabId);
    let canceled = false;
    let current: RowStatement | null = null;

    return {
      execute: async (): Promise<NgQueryResult[]> => {
        const connection = hasReserved ? this.peekConnection(tabId) : await this.getMainConnection();
        try {
          return await this.executeQuery(queryText, {
            connection,
            tabId,
            onStatement: (statement: RowStatement) => { current = statement; },
            isCanceled: () => canceled,
          });
        } catch (err) {
          if (canceled) {
            err.sqlectronError = 'CANCELED_BY_USER';
          }
          throw err;
        } finally {
          current = null;
        }
      },
      cancel: async (): Promise<void> => {
        canceled = true;
        if (!current) return;
        const statement = current;
        await new Promise<void>((resolve, reject) => {
          statement.cancel((err) => err ? reject(err) : resolve());
        });
      },
    };
  }

  // Table data *****************************************************************

  private buildFilterString(filters: string | TableFilter[]): string {
    if (_.isString(filters)) return filters ? `WHERE ${filters}` : '';
    if (!filters?.length) return '';
    const clauses = filters.map((item) => {
      const field = this.wrapIdentifier(item.field);
      const type = item.type.toUpperCase();
      if (item.type.includes('is')) {
        return `${field} ${type} NULL`;
      }
      if (_.isArray(item.value)) {
        return `${field} ${type} (${item.value.map((v) => quoteSnowflakeString(v)).join(',')})`;
      }
      return `${field} ${type} ${quoteSnowflakeString(item.value)}`;
    });
    return `WHERE ${joinFilters(clauses, filters)}`;
  }

  private buildOrderBy(orderBy: OrderBy[]): string {
    if (!orderBy?.length) return '';
    return 'ORDER BY ' + orderBy.map((item: any) => {
      if (_.isObject(item)) {
        return `${this.wrapIdentifier((item as OrderBy).field)} ${(item as OrderBy).dir.toUpperCase()}`;
      }
      return this.wrapIdentifier(item);
    }).join(', ');
  }

  private buildSelect(table: string, orderBy: OrderBy[], filters: string | TableFilter[], schema: string, selects: string[] = ['*']): string {
    const selectList = (selects?.length ? selects : ['*']).map((s) => this.wrapIdentifier(s)).join(', ');
    return [
      `SELECT ${selectList} FROM ${this.qualified(table, schema)}`,
      this.buildFilterString(filters),
      this.buildOrderBy(orderBy),
    ].filter((p) => !!p).join(' ');
  }

  async selectTopSql(table: string, offset: number, limit: number, orderBy: OrderBy[], filters: string | TableFilter[], schema: string = this._defaultSchema, selects: string[] = ['*']): Promise<string> {
    const base = this.buildSelect(table, orderBy, filters, schema, selects);
    const limitClause = _.isNumber(limit) ? ` LIMIT ${limit}` : '';
    const offsetClause = _.isNumber(offset) ? `${limitClause ? '' : ' LIMIT NULL'} OFFSET ${offset}` : '';
    return `${base}${limitClause}${offsetClause}`;
  }

  async selectTop(table: string, offset: number, limit: number, orderBy: OrderBy[], filters: string | TableFilter[], schema: string = this._defaultSchema, selects: string[] = ['*']): Promise<TableResult> {
    const sql = await this.selectTopSql(table, offset, limit, orderBy, filters, schema, selects);
    const result = await this.driverExecuteSingle(sql, { rowMode: 'object' });
    const fields = this.parseQueryResultColumns(result);
    const rows = await this.serializeQueryResult(result, fields);
    return { result: rows, fields };
  }

  async selectTopStream(table: string, orderBy: OrderBy[], filters: string | TableFilter[], chunkSize: number, schema: string = this._defaultSchema): Promise<StreamResults> {
    const query = this.buildSelect(table, orderBy, filters, schema);
    const [columns, totalRows] = await Promise.all([
      this.listTableColumns(table, schema),
      this.getTableLength(table, schema),
    ]);
    return {
      totalRows,
      columns,
      cursor: new SnowflakeCursor(() => this.getMainConnection(), query, chunkSize, FETCH_AS_STRING),
    };
  }

  async queryStream(query: string, chunkSize: number): Promise<StreamResults> {
    return {
      cursor: new SnowflakeCursor(() => this.getMainConnection(), query, chunkSize, FETCH_AS_STRING),
    };
  }

  async getTableLength(table: string, schema: string = this._defaultSchema): Promise<number> {
    const result = await this.driverExecuteSingle(
      `SELECT COUNT(*) AS "total" FROM ${this.qualified(table, schema)}`,
      { rowMode: 'object' }
    );
    return Number(result.rows[0]?.total ?? 0);
  }

  async getQuerySelectTop(table: string, limit: number, schema: string = this._defaultSchema): Promise<string> {
    return `SELECT * FROM ${this.qualified(table, schema)} LIMIT ${limit}`;
  }

  // Manual transactions ********************************************************

  async reserveConnection(tabId: number): Promise<void> {
    this.throwIfHasConnection(tabId);
    const max = Number(BksConfig.db?.snowflake?.maxReservedConnections) || 5;
    if (this.reservedConnections.size >= max) {
      throw new Error(errorMessages.maxReservedConnections);
    }
    const connection = await this.openSession();
    this.pushConnection(tabId, connection);
  }

  async releaseConnection(tabId: number): Promise<void> {
    const connection = this.popConnection(tabId);
    if (!connection) return;
    try {
      await this.runOn(connection, 'ROLLBACK');
    } catch (e) {
      log.debug('Rollback on release failed', e?.message);
    }
    await this.closeSession(connection);
  }

  async startTransaction(tabId: number): Promise<void> {
    await this.runOn(this.peekConnection(tabId), 'BEGIN');
  }

  async commitTransaction(tabId: number): Promise<void> {
    await this.runOn(this.peekConnection(tabId), 'COMMIT');
  }

  async rollbackTransaction(tabId: number): Promise<void> {
    await this.runOn(this.peekConnection(tabId), 'ROLLBACK');
  }

  // Import *********************************************************************

  protected async runWithConnection<T>(child: (c: Connection) => Promise<T>): Promise<T> {
    const connection = await this.openSession();
    try {
      return await child(connection);
    } finally {
      await this.closeSession(connection);
    }
  }

  async importBeginCommand(_table: TableOrView, importOptions?: ImportFuncOptions): Promise<any> {
    return await this.rawExecuteQuery('BEGIN', { ...importOptions?.executeOptions });
  }

  async importTruncateCommand(table: TableOrView, importOptions?: ImportFuncOptions): Promise<any> {
    return await this.rawExecuteQuery(`TRUNCATE TABLE ${this.qualified(table.name, table.schema)}`, { ...importOptions?.executeOptions });
  }

  async importLineReadCommand(_table: TableOrView, sqlString: string | string[], importOptions?: ImportFuncOptions): Promise<any> {
    const sql = _.isArray(sqlString) ? sqlString.join(';') : sqlString;
    return await this.rawExecuteQuery(sql, { ...importOptions?.executeOptions, multiple: true });
  }

  async importCommitCommand(_table: TableOrView, importOptions?: ImportFuncOptions): Promise<any> {
    return await this.rawExecuteQuery('COMMIT', { ...importOptions?.executeOptions });
  }

  async importRollbackCommand(_table: TableOrView, importOptions?: ImportFuncOptions): Promise<any> {
    return await this.rawExecuteQuery('ROLLBACK', { ...importOptions?.executeOptions });
  }

  // Fields *********************************************************************

  protected parseQueryResultColumns(qr: SnowflakeResult): BksField[] {
    return qr.columns.map((c) => ({
      name: c.name,
      bksType: (c.binary ? 'BINARY' : 'UNKNOWN') as BksFieldType,
    }));
  }

  protected parseTableColumn(column: Record<string, any>): BksField {
    return {
      name: column.COLUMN_NAME,
      bksType: String(column.DATA_TYPE).toUpperCase().includes('BINARY') ? 'BINARY' : 'UNKNOWN',
    };
  }
}

export default async function (server: IDbConnectionServer, database: IDbConnectionDatabase) {
  const client = new SnowflakeClient(server, database);
  await client.connect();
  return client;
}
